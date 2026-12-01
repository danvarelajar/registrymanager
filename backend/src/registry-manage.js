import crypto from 'crypto';
import * as db from './db.js';
import * as registry from './registry.js';
import { isOcirHost, ocirNamespaceFromUsername, resolveDockerAuth } from './docker-auth.js';
import { mapLimit } from './map-limit.js';
import { logger } from './logger.js';

const CONCURRENCY = 4;
const TAG_PAGE_SIZE = 1000; // getTags reads a single page of this size
const REPOSITORY = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/;

export class RequestError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function requireRegistry(registryId) {
  const r = db.getRegistryById(registryId);
  if (!r) throw new RequestError(404, 'Registry not found');
  return r;
}

async function ocirNamespace(r) {
  const auth = await resolveDockerAuth(r.hostname, r.port);
  const ns = ocirNamespaceFromUsername(auth?.username);
  if (!ns) throw new RequestError(400, `OCIR requires docker login for ${r.hostname}.`);
  return ns;
}

/** OCIR answers 403 or 404 for a repository that does not exist or is not visible to this login. */
function isMissing(err) {
  return /Tags list failed: (403|404)/.test(err.message || '');
}

/**
 * Repositories to show in the browser. OCIR does not let a docker login list every repository,
 * so check the ones this app knows: scanned images, earlier pushes and ones added by hand.
 */
export async function listRepositories(registryId) {
  const r = requireRegistry(registryId);
  if (!isOcirHost(r.hostname)) return { repositories: await registry.getCatalog(registryId), partial: false };

  const ns = await ocirNamespace(r);
  const candidates = new Set(db.getKnownRepositories(registryId));
  for (const file of db.getScanCache().files) {
    if (file?.component) candidates.add(`${ns}/${file.component}`.toLowerCase());
  }

  const repositories = [];
  let firstError = null;
  await mapLimit([...candidates], CONCURRENCY, async (repository) => {
    try {
      await registry.getTags(registryId, repository);
      repositories.push(repository);
      db.addKnownRepository(registryId, repository);
    } catch (err) {
      if (!isMissing(err)) firstError = firstError || err;
    }
  });
  // Never present a failed check as "this repository does not exist".
  if (firstError) throw firstError;
  return { repositories: repositories.sort(), partial: true, namespace: ns };
}

/** Full OCIR repository name. Accepts webui, <namespace>/webui or <host>/<namespace>/webui. */
async function resolveOcirRepository(registryId, input) {
  const r = requireRegistry(registryId);
  if (!isOcirHost(r.hostname)) throw new RequestError(400, 'Only OCIR repositories need to be added by name.');
  const ns = await ocirNamespace(r);

  let name = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const host = r.hostname.toLowerCase();
  if (name.startsWith(`${host}/`)) name = name.slice(host.length + 1);
  if (!name.startsWith(`${ns}/`)) name = `${ns}/${name}`;
  if (name.length > 255 || !REPOSITORY.test(name)) {
    throw new RequestError(400, 'Enter a repository name without a tag, for example webui.');
  }
  return { r, name };
}

/** The repository's tags, or null when OCIR says it is missing or not readable. */
async function readTags(registryId, name) {
  try {
    return await registry.getTags(registryId, name);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Add an existing OCIR repository to the list. Never creates one. */
export async function addRepository(registryId, input) {
  const { name } = await resolveOcirRepository(registryId, input);
  if (!(await readTags(registryId, name))) {
    throw Object.assign(
      new RequestError(404, `${name} was not found, or this docker login cannot read it.`),
      { code: 'REPOSITORY_NOT_FOUND', repository: name }
    );
  }
  db.addKnownRepository(registryId, name);
  return name;
}

/**
 * Create an OCIR repository. A docker login cannot create an empty one, but OCIR can create a
 * repository on the first push, so this pushes a tiny placeholder image.
 *
 * OCIR answers 403 both for a missing repository and for one this login cannot read. The
 * placeholder gets a unique tag, so it cannot replace an image if the repository does exist.
 */
export async function createRepository(registryId, { repository, confirm }) {
  const { r, name } = await resolveOcirRepository(registryId, repository);
  if (confirm !== name) throw new RequestError(400, `Confirm the full repository name (${name}) to create it.`);

  if (await readTags(registryId, name)) {
    db.addKnownRepository(registryId, name);
    return { repository: name, created: false, verified: true, placeholder: null };
  }

  const placeholder = `fsrm-placeholder-${crypto.randomUUID()}`;
  const ctx = { registry: r.name, repository: name, placeholder };
  logger.info('registry', `Creating ${name} on ${r.name}`, ctx);
  let pushError = null;
  try {
    await registry.pushPlaceholderImage(registryId, name, placeholder);
  } catch (err) {
    pushError = err;
  }

  // A push can fail or time out after OCIR has created the repository, so check either way.
  // A new repository may also take a moment to become readable.
  let tags = null;
  for (let attempt = 0; attempt < 3 && !tags; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
    tags = await readTags(registryId, name).catch((err) => {
      logger.warn('registry', `Could not check ${name} after creating it`, { ...ctx, error: err });
      return null;
    });
    if (pushError?.statusCode && !tags) break;
  }

  if (pushError && !tags) {
    if ([401, 403].includes(pushError.statusCode)) {
      throw new RequestError(
        403,
        `OCIR refused to create ${name}. The account needs "Create repository on first push in root compartment" turned on, ` +
          `and your user needs permission to create repositories there. You can also create it in the Oracle Console, ` +
          `then add it here. (${pushError.message})`
      );
    }
    if (pushError.statusCode) throw pushError;
    throw new Error(`The connection failed before OCIR confirmed ${name}. It may have been created; try adding it to the list. (${pushError.message})`);
  }

  db.addKnownRepository(registryId, name);
  const listed = Boolean(tags?.includes(placeholder));
  const verified = listed && !pushError;
  if (pushError) {
    logger.warn('registry', `${name} can be read now, but the placeholder push reported an error`, { ...ctx, error: pushError });
  } else {
    logger.info('registry', `Created ${name} on ${r.name}`, { ...ctx, verified });
  }
  return {
    repository: name,
    created: true,
    verified,
    placeholder: listed || !pushError ? placeholder : null,
  };
}

/**
 * The image behind a tag, and every tag pointing at it. Registries delete images rather than
 * tags, so all of these tags disappear together. Any failed lookup fails the whole call,
 * because an incomplete list would hide what a delete removes.
 */
export async function inspectImage(registryId, repository, tag) {
  requireRegistry(registryId);
  const tags = await registry.getTags(registryId, repository);
  if (!tags.includes(tag)) throw new RequestError(404, `${repository}:${tag} no longer exists.`);
  if (tags.length >= TAG_PAGE_SIZE) {
    throw new RequestError(409, `${repository} has too many tags to check which ones share this image.`);
  }
  const digests = await mapLimit(tags, CONCURRENCY, (t) => registry.getManifestDigest(registryId, repository, t));
  const digest = digests[tags.indexOf(tag)];
  if (!/^sha256:[0-9a-f]{64}$/.test(digest || '') || digests.some((d) => !d)) {
    throw new Error('The registry did not return an image digest for every tag, so nothing was deleted.');
  }
  return { digest, tags: tags.filter((_, i) => digests[i] === digest).sort() };
}

/**
 * Delete the image behind a tag. The caller passes the digest and tags the user confirmed;
 * if either has changed since, nothing is deleted.
 */
export async function deleteImage(registryId, { repository, tag, digest, tags }) {
  const r = requireRegistry(registryId);
  const now = await inspectImage(registryId, repository, tag);
  const confirmed = [...new Set(tags)].sort();
  if (now.digest !== digest || JSON.stringify(now.tags) !== JSON.stringify(confirmed)) {
    throw new RequestError(409, 'This image or its tags changed after you confirmed. Nothing was deleted; review it and try again.');
  }

  try {
    await registry.deleteManifest(registryId, repository, digest);
  } catch (err) {
    if (isOcirHost(r.hostname) && [401, 403].includes(err.statusCode)) {
      throw new RequestError(403, `OCIR refused the delete. Deleting images needs "manage repos" permission in the compartment. (${err.message})`);
    }
    throw err;
  }
  logger.info('registry', `Delete accepted for ${repository}@${digest} on ${r.name}`, {
    registry: r.name, repository, digest, tags: confirmed,
  });

  // The delete has been accepted; a failed check must not make it look like it was not.
  let remaining = null;
  try {
    const left = await registry.getTags(registryId, repository);
    remaining = confirmed.filter((t) => left.includes(t));
  } catch (err) {
    if (isMissing(err)) remaining = [];
    else logger.warn('registry', `Could not check ${repository} after the delete`, { registry: r.name, error: err });
  }
  if (remaining?.length) {
    logger.warn('registry', `${repository} still lists ${remaining.join(', ')} after the delete`, { registry: r.name, digest });
  }
  return { accepted: true, verified: remaining !== null && remaining.length === 0, remaining };
}
