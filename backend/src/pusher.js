import Docker from 'dockerode';
import fs from 'fs';
import { addKnownRepository, getRegistryById } from './db.js';
import { parseTarManifest } from './tar-parser.js';
import path from 'path';
import { imageRegistryHost, imageDestination, resolveDockerAuth, dockerConfigPath } from './docker-auth.js';
import { logger } from './logger.js';
import { createSpeedMeter, createUploadTracker } from './push-progress.js';

const docker = new Docker();

// The UI polls twice a second, so there is no point in updating much more often.
const PROGRESS_INTERVAL_MS = 250;
const LOAD_START = 5;
const LOAD_END = 20;
const PUSH_END = 95;
const CANCELLED_LOAD_WAIT_MS = 15000;

export function cancelledError() {
  const err = new Error('Push cancelled');
  err.code = 'PUSH_CANCELLED';
  return err;
}

export function isCancelledError(err) {
  return err?.code === 'PUSH_CANCELLED' || /push cancelled/i.test(err?.message || '');
}

function explainRegistryError(message) {
  if (/\.ocir\.io\//.test(message) && /\b403\b/.test(message)) {
    return `${message} OCIR accepted the login, then denied the upload. This user needs permission to manage repos in the compartment that contains the repository.`;
  }
  return message;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelledError();
}

function waitForProgress(stream, signal, onEvent) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const onAbort = () => {
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
      finish(reject, cancelledError());
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    docker.modem.followProgress(
      stream,
      (err, output) => {
        if (signal?.aborted) return finish(reject, cancelledError());
        if (err) return finish(reject, err);
        const failed = Array.isArray(output) ? output.find((event) => event && event.error) : null;
        if (failed) return finish(reject, new Error(explainRegistryError(failed.error)));
        finish(resolve, output);
      },
      (event) => {
        try {
          onEvent?.(event);
        } catch {
          /* logging must never break a push */
        }
      }
    );
  });
}

function authconfigFor(auth, host) {
  if (!auth?.username || !auth.password) return {};
  return {
    username: auth.username,
    password: auth.password,
    serveraddress: host,
  };
}

async function removeImage(ref, ctx) {
  try {
    await docker.getImage(ref).remove();
    logger.debug('docker', `Removed local image ${ref}`, ctx);
  } catch (err) {
    if (err.statusCode !== 404) logger.warn('docker', `Failed to remove local image ${ref}`, { ...ctx, error: err });
  }
}

async function imageExists(ref) {
  try {
    await docker.getImage(ref).inspect();
    return true;
  } catch (err) {
    if (err.statusCode === 404) return false;
    throw err;
  }
}

/**
 * Once Docker has the whole tar it still registers the image shortly after the request is
 * aborted, so wait for it to appear before removing it. This runs before the push is reported
 * as cancelled, so it cannot remove an image loaded by a later push.
 */
async function removeCancelledLoad(ref, ctx) {
  const deadline = Date.now() + CANCELLED_LOAD_WAIT_MS;
  try {
    while (Date.now() < deadline) {
      if (await imageExists(ref)) {
        await removeImage(ref, ctx);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    logger.warn('docker', `${ref} had not appeared ${seconds(CANCELLED_LOAD_WAIT_MS)} after the cancel. If Docker finishes loading it later, remove it with: docker rmi ${ref}`, ctx);
  } catch (err) {
    logger.warn('docker', `Could not check for a leftover image ${ref}`, { ...ctx, error: err });
  }
}

// Docker push/load stream events worth keeping. Per-chunk progress lines are skipped.
const NOISY_STATUS = /^(Pushing|Preparing|Waiting|Loading layer)$/;

function streamEventLogger(ctx, step) {
  const seen = new Set();
  return (event) => {
    if (!event) return;
    if (event.error) {
      logger.error('docker', `Docker ${step} error: ${event.error}`, { ...ctx, layer: event.id });
      return;
    }
    const status = String(event.status || event.stream || '').trim();
    if (!status || NOISY_STATUS.test(status)) return;
    const key = `${event.id || ''}|${status}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (/^Retrying in/i.test(status)) {
      logger.warn('docker', `Layer ${event.id || '?'}: ${status}`, { ...ctx, step });
    } else if (/digest: sha256/i.test(status)) {
      logger.info('docker', status, { ...ctx, step });
    } else {
      logger.debug('docker', event.id ? `Layer ${event.id}: ${status}` : status, { ...ctx, step });
    }
  };
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Push a single tar file to selected registries.
 * registryKeys: array of registry IDs
 * signal: optional AbortSignal to cancel mid-push
 */
export async function pushTar(filePath, registryKeys, onProgress, signal) {
  const startTime = Date.now();

  const emit = (stage, progress, message, extra = {}) => {
    // Once cancelled, leave the server's "Cancelling" state in place.
    if (signal?.aborted) return;
    onProgress?.({ stage, progress, message, elapsed: Date.now() - startTime, ...extra });
  };

  const file = path.basename(filePath);
  let sizeBytes;
  try {
    sizeBytes = fs.statSync(filePath).size;
  } catch {
    /* reported by the load step */
  }
  const baseCtx = { file, filePath, sizeMB: sizeBytes != null ? Math.round(sizeBytes / 1048576) : undefined };

  throwIfAborted(signal);
  emit('parsing', 0, 'Reading manifest...');
  let manifest;
  try {
    manifest = await parseTarManifest(filePath);
  } catch (err) {
    logger.error('push', `Could not read image manifest from ${file}`, { ...baseCtx, step: 'parse', error: err });
    throw err;
  }
  const { component, tag, fullRepoTag, originalRepoTag, layerSizes } = manifest;
  const loadedImageRef = originalRepoTag || `${component}:${tag}`;
  const ctx = { ...baseCtx, image: `${component}:${tag}` };
  logger.info('push', `Starting push of ${component}:${tag}`, { ...ctx, sourceRef: loadedImageRef, registries: registryKeys });

  const targets = [];
  for (const key of registryKeys) {
    throwIfAborted(signal);
    const registry = getRegistryById(key);
    if (!registry) throw new Error(`Unknown registry: ${key}`);
    const host = imageRegistryHost(registry);
    const auth = await resolveDockerAuth(registry.hostname, registry.port);
    let dest;
    try {
      dest = imageDestination(registry, component, tag, auth);
    } catch (err) {
      logger.error('push', `Cannot work out destination on ${registry.name}`, {
        ...ctx,
        registry: registry.name,
        host,
        dockerConfig: dockerConfigPath(),
        error: err,
      });
      throw err;
    }
    logger.debug('auth', auth?.username
      ? `Using docker login for ${host} as ${auth.username}`
      : `No docker login found for ${host}; pushing anonymously`, {
      ...ctx,
      registry: registry.name,
      host,
      dockerConfig: dockerConfigPath(),
    });
    const remoteRepo = `${host}/${dest.repository}`;
    targets.push({
      registryId: registry.id,
      repository: dest.repository,
      name: registry.name,
      target: `${remoteRepo}:${dest.tag}`,
      remoteRepo,
      tag: dest.tag,
      authconfig: authconfigFor(auth, host),
    });
  }

  throwIfAborted(signal);
  const existedBefore = await imageExists(loadedImageRef);
  throwIfAborted(signal);
  emit('loading', LOAD_START, 'Loading image into Docker...');
  const loadStart = Date.now();
  logger.info('push', `Loading ${file} into Docker`, { ...ctx, step: 'load' });
  const fileStream = fs.createReadStream(filePath);
  const abortFile = () => {
    try {
      fileStream.destroy();
    } catch {
      /* ignore */
    }
  };
  signal?.addEventListener('abort', abortFile, { once: true });

  // Docker reports nothing until the load has finished, so measure how much of the tar it has read.
  const loadSpeed = createSpeedMeter();
  const loadTimer = setInterval(() => {
    if (!sizeBytes) return;
    const current = Math.min(fileStream.bytesRead, sizeBytes);
    const pct = LOAD_START + (current / sizeBytes) * (LOAD_END - LOAD_START);
    if (current >= sizeBytes) {
      emit('loading', pct, 'Docker is unpacking the image...', { indeterminate: true });
    } else {
      emit('loading', pct, 'Loading image into Docker...', {
        bytes: { current, total: sizeBytes, perSecond: loadSpeed(current) },
      });
    }
  }, PROGRESS_INTERVAL_MS);

  try {
    // loadImage only resolves once the load is done. Closing the file alone leaves the request
    // half-sent and Docker waiting for the rest, so cancelling has to abort the request itself.
    const loadStream = await docker.loadImage(fileStream, { abortSignal: signal });
    await waitForProgress(loadStream, signal, streamEventLogger(ctx, 'load'));
  } catch (err) {
    if (signal?.aborted) {
      logger.warn('push', `Loading ${file} cancelled after ${seconds(Date.now() - loadStart)}`, { ...ctx, step: 'load' });
      // Keep an image that was already there. A partly sent tar leaves nothing to remove.
      if (!existedBefore && sizeBytes && fileStream.bytesRead >= sizeBytes) {
        await removeCancelledLoad(loadedImageRef, ctx);
      }
      throw cancelledError();
    }
    logger.error('push', `Loading ${file} into Docker failed`, { ...ctx, step: 'load', error: err });
    throw err;
  } finally {
    clearInterval(loadTimer);
    signal?.removeEventListener('abort', abortFile);
  }
  logger.info('push', `Loaded ${loadedImageRef} in ${seconds(Date.now() - loadStart)}`, { ...ctx, step: 'load' });
  emit('loading', LOAD_END, 'Image loaded');

  const total = targets.length;
  const progressPerTarget = (PUSH_END - LOAD_END) / total;
  let pushed = 0;
  const pushedRefs = [];

  try {
    for (const target of targets) {
      throwIfAborted(signal);
      const tctx = { ...ctx, registry: target.name, target: target.target };
      emit('tagging', LOAD_END + pushed * progressPerTarget, `Tagging for ${target.name}...`);
      try {
        const img = docker.getImage(loadedImageRef);
        await img.tag({ repo: target.remoteRepo, tag: target.tag });
      } catch (err) {
        logger.error('push', `Tagging ${loadedImageRef} as ${target.target} failed`, { ...tctx, step: 'tag', error: err });
        throw err;
      }
      pushedRefs.push(target.target);

      throwIfAborted(signal);
      const basePct = LOAD_END + pushed * progressPerTarget;
      emit('pushing', basePct, `Preparing upload to ${target.name}...`, { target: target.target, indeterminate: true });

      const tracker = createUploadTracker(layerSizes);
      const uploadSpeed = createSpeedMeter();
      const logEvent = streamEventLogger(tctx, 'push');
      let bestFraction = 0;
      let lastEmit = 0;
      const onPushEvent = (event) => {
        logEvent(event);
        if (!tracker.update(event)) return;
        const { current, total: totalBytes, sent } = tracker.totals();
        if (!totalBytes) return;
        const complete = current >= totalBytes;
        const now = Date.now();
        if (!complete && now - lastEmit < PROGRESS_INTERVAL_MS) return;
        lastEmit = now;
        // A retried layer restarts at zero; the byte count shows that, but the bar never moves back.
        bestFraction = Math.max(bestFraction, current / totalBytes);
        const pct = basePct + bestFraction * progressPerTarget;
        if (complete) {
          emit('pushing', pct, `Waiting for ${target.name} to confirm the upload...`, {
            target: target.target,
            indeterminate: true,
          });
        } else {
          emit('pushing', pct, `Uploading to ${target.name}...`, {
            target: target.target,
            bytes: { current, total: totalBytes, perSecond: uploadSpeed(sent) },
          });
        }
      };

      const pushStart = Date.now();
      logger.info('push', `Pushing ${target.target}`, { ...tctx, step: 'push' });
      try {
        const pushStream = await docker.getImage(target.target).push({
          authconfig: target.authconfig,
          abortSignal: signal,
        });
        await waitForProgress(pushStream, signal, onPushEvent);
      } catch (err) {
        if (signal?.aborted) {
          logger.warn('push', `Push of ${target.target} cancelled after ${seconds(Date.now() - pushStart)}`, { ...tctx, step: 'push' });
          throw cancelledError();
        }
        logger.error('push', `Push of ${target.target} failed after ${seconds(Date.now() - pushStart)}`, {
          ...tctx,
          step: 'push',
          error: err,
        });
        throw err;
      }
      addKnownRepository(target.registryId, target.repository);
      logger.info('push', `Pushed ${target.target} in ${seconds(Date.now() - pushStart)}`, { ...tctx, step: 'push' });

      pushed++;
      emit('pushing', LOAD_END + pushed * progressPerTarget, `Pushed to ${target.name}`);
    }
  } finally {
    emit('cleanup', PUSH_END, 'Removing Docker images...');
    const toRemove = new Set([...pushedRefs, loadedImageRef]);
    for (const ref of toRemove) {
      await removeImage(ref, ctx);
    }
  }

  throwIfAborted(signal);
  logger.info('push', `Finished ${component}:${tag} in ${seconds(Date.now() - startTime)}`, ctx);
  emit('done', 100, 'Complete', { component, tag });
  return { component, tag, fullRepoTag };
}
