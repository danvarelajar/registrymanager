import { useCallback, useEffect, useRef, useState } from 'react';
import { addRepository, createRepository, deleteImage, getCatalog, getConfig, getTags, inspectImage } from '../api';
import type { Catalog, Registry, RegistryImage } from '../api';

type PendingCreate = {
  registry: Registry;
  repo: string;
};

type PendingDelete = {
  registry: Registry;
  repo: string;
  tag: string;
  image: RegistryImage;
};

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error ? e.message : fallback;
}

export function RegistryBrowser() {
  const [registries, setRegistries] = useState<Registry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);
  const [tags, setTags] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newRepo, setNewRepo] = useState('');
  const [adding, setAdding] = useState(false);
  const [addedRepo, setAddedRepo] = useState<string | null>(null);
  const [checkingTag, setCheckingTag] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(null);
  const [creating, setCreating] = useState(false);

  // What is on screen now, so a slow response for something else is ignored.
  const view = useRef({ registry: selected, repo: expandedRepo });
  view.current = { registry: selected, repo: expandedRepo };

  useEffect(() => {
    getConfig()
      .then((c) => {
        const r: Registry[] = c.registries || [];
        setRegistries(r);
        setSelected((current) => current ?? r[0]?.id ?? null);
      })
      .catch((e) => setError(messageOf(e, 'Failed to load registries')));
  }, []);

  useEffect(() => {
    if (!selected) return;
    let stale = false;
    setLoading(true);
    setError(null);
    setNotice(null);
    setCatalog(null);
    setExpandedRepo(null);
    setTags(null);
    setNewRepo('');
    getCatalog(selected)
      .then((c) => !stale && setCatalog(c))
      .catch((e) => !stale && setError(messageOf(e, 'Failed to load repositories')))
      .finally(() => !stale && setLoading(false));
    return () => {
      stale = true;
    };
  }, [selected]);

  const loadTags = useCallback(async (registryId: string, repo: string) => {
    const isCurrent = () => view.current.registry === registryId && view.current.repo === repo;
    try {
      const t = await getTags(registryId, repo);
      if (isCurrent()) setTags(t);
    } catch (e) {
      if (isCurrent()) setError(messageOf(e, 'Failed to load tags'));
    }
  }, []);

  const showRepo = (registryId: string, repo: string | null) => {
    view.current.repo = repo;
    setExpandedRepo(repo);
    setTags(null);
    setError(null);
    if (repo) loadTags(registryId, repo);
  };

  const toggleRepo = (repo: string) => {
    if (selected) showRepo(selected, expandedRepo === repo ? null : repo);
  };

  // Bring a repository that was just added into view once its row exists.
  useEffect(() => {
    if (!addedRepo) return;
    document.getElementById(`repo-${addedRepo}`)?.scrollIntoView({ block: 'center' });
    setAddedRepo(null);
  }, [addedRepo]);

  /** Put a repository in the list, then open it and scroll to it. */
  const revealRepo = (registryId: string, repo: string) => {
    setCatalog((c) => c && { ...c, repositories: [...new Set([...c.repositories, repo])].sort() });
    setNewRepo('');
    showRepo(registryId, repo);
    setAddedRepo(repo);
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !newRepo.trim()) return;
    const registryId = selected;
    setAdding(true);
    setError(null);
    setNotice(null);
    try {
      const { repository: repo, found } = await addRepository(registryId, newRepo);
      if (view.current.registry !== registryId) return;
      if (!found) {
        const registry = registries.find((r) => r.id === registryId);
        if (registry) setPendingCreate({ registry, repo });
        return;
      }
      setNotice(catalog?.repositories.includes(repo) ? `${repo} is already in the list.` : `Added ${repo} to the list.`);
      revealRepo(registryId, repo);
    } catch (err) {
      if (view.current.registry === registryId) setError(messageOf(err, 'Failed to add repository'));
    } finally {
      setAdding(false);
    }
  };

  const confirmCreate = async () => {
    if (!pendingCreate) return;
    const { registry, repo } = pendingCreate;
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const result = await createRepository(registry.id, repo);
      if (!result.created) {
        setNotice(`${result.repository} already exists, so nothing was created. It's now in the list.`);
      } else if (result.verified) {
        setNotice(`Created ${result.repository}. It contains the placeholder image ${result.placeholder}.`);
      } else {
        setNotice(
          `${result.repository} was added to the list, but creating it could not be fully confirmed. Check the Logs tab.`
        );
      }
      if (view.current.registry === registry.id) revealRepo(registry.id, result.repository);
    } catch (e) {
      setError(messageOf(e, 'Failed to create repository'));
    } finally {
      setCreating(false);
      setPendingCreate(null);
    }
  };

  // Look up every tag sharing the image first, so the confirmation shows all that will go.
  const askDelete = async (repo: string, tag: string) => {
    const registry = registries.find((r) => r.id === selected);
    if (!registry) return;
    setError(null);
    setNotice(null);
    setCheckingTag(tag);
    try {
      const image = await inspectImage(registry.id, repo, tag);
      if (view.current.registry === registry.id && view.current.repo === repo) {
        setPending({ registry, repo, tag, image });
      }
    } catch (e) {
      setError(messageOf(e, 'Failed to look up image'));
    } finally {
      setCheckingTag(null);
    }
  };

  const confirmDelete = async () => {
    if (!pending) return;
    const { registry, repo, tag, image } = pending;
    setDeleting(true);
    try {
      const result = await deleteImage(registry.id, repo, tag, image);
      if (result.verified) {
        setNotice(`Deleted from ${repo}: ${image.tags.join(', ')}`);
      } else if (result.remaining) {
        setNotice(
          `${registry.name} accepted the delete, but still lists: ${result.remaining.join(', ')}. Check again later.`
        );
      } else {
        setNotice(`${registry.name} accepted the delete, but the result could not be checked.`);
      }
    } catch (e) {
      setError(messageOf(e, 'Delete failed'));
    } finally {
      setDeleting(false);
      setPending(null);
      loadTags(registry.id, repo);
    }
  };

  const repos = catalog?.repositories ?? [];

  return (
    <div className="max-w-3xl space-y-6">
      <h2 className="text-lg font-semibold text-white">Registry browser</h2>

      <div className="flex flex-wrap gap-2">
        {registries.map((r) => (
          <button
            key={r.id}
            onClick={() => setSelected(r.id)}
            className={`rounded-lg px-4 py-2 text-sm font-medium transition ${
              selected === r.id
                ? 'bg-accent-600 text-white'
                : 'bg-surface-800 text-slate-400 hover:bg-slate-700 hover:text-surface-200'
            }`}
          >
            {r.name}
          </button>
        ))}
      </div>

      {/* Stays in view, because the list can be longer than the screen. */}
      {(error || notice) && (
        <div className="sticky top-4 z-10 space-y-2 rounded-lg bg-surface-950">
          {error && (
            <div
              role="alert"
              className="break-words rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200"
            >
              {error}
            </div>
          )}
          {notice && (
            <div
              role="status"
              className="break-words rounded-lg border border-sky-500/30 bg-sky-500/10 px-4 py-3 text-sm text-sky-200"
            >
              {notice}
            </div>
          )}
        </div>
      )}

      {catalog?.partial && (
        <div className="space-y-3 rounded-xl border border-surface-800 bg-surface-900 p-4">
          <div>
            <h3 className="text-sm font-medium text-surface-200">Add or create a repository</h3>
            <p className="mt-1 text-sm text-slate-400">
              OCIR doesn't let this docker login list every repository, so the list below only has ones this app knows
              from scans and pushes. To add another, enter its exact name. If it isn't found, you can choose to create
              it.
            </p>
          </div>
          <form onSubmit={handleAdd} className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm text-slate-400">{catalog.namespace}/</span>
            <input
              value={newRepo}
              onChange={(e) => setNewRepo(e.target.value)}
              placeholder="Exact name, e.g. team/my-image"
              aria-label="Repository name"
              className="min-w-48 flex-1 rounded-lg border border-surface-800 bg-surface-950 px-3 py-2 text-sm text-surface-200 placeholder:text-slate-500"
            />
            <button
              type="submit"
              disabled={adding || !newRepo.trim()}
              className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white hover:bg-accent-500 disabled:opacity-50"
            >
              {adding ? 'Checking…' : 'Add to list'}
            </button>
          </form>
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-surface-800 bg-surface-900 px-6 py-12 text-center text-slate-400">
          Loading repositories…
        </div>
      ) : catalog ? (
        <div className="overflow-hidden rounded-xl border border-surface-800 bg-surface-900">
          {repos.length === 0 ? (
            <div className="px-6 py-12 text-center text-slate-400">No repositories found.</div>
          ) : (
            <div className="divide-y divide-surface-800">
              {repos.map((repo) => (
                <div key={repo} id={`repo-${repo}`}>
                  <button
                    onClick={() => toggleRepo(repo)}
                    aria-expanded={expandedRepo === repo}
                    className="flex w-full items-center gap-2.5 px-4 py-2.5 text-left hover:bg-surface-800/50"
                  >
                    <svg
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                      className={`h-3.5 w-3.5 shrink-0 fill-none stroke-current text-slate-500 transition-transform ${
                        expandedRepo === repo ? 'rotate-90' : ''
                      }`}
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M6 3.5 10.5 8 6 12.5" />
                    </svg>
                    <RepoName repo={repo} namespace={catalog.namespace} />
                  </button>
                  {expandedRepo === repo && (
                    <div className="pb-4 pl-10 pr-4 pt-1">
                      {tags === null ? (
                        <p className="text-sm text-slate-400">{error ? 'Tags unavailable' : 'Loading tags…'}</p>
                      ) : tags.length === 0 ? (
                        <p className="text-sm text-slate-400">No tags</p>
                      ) : (
                        <ul className="flex flex-wrap gap-2">
                          {tags.map((tag) => (
                            <li
                              key={tag}
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-slate-700 bg-surface-800/60 py-0.5 pl-2.5 pr-0.5"
                            >
                              <span className="min-w-0 break-all font-mono text-xs text-surface-200">{tag}</span>
                              <button
                                onClick={() => askDelete(repo, tag)}
                                disabled={checkingTag !== null}
                                aria-label={`Delete ${tag}`}
                                title={`Delete ${tag}`}
                                className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-slate-400 transition-colors hover:bg-red-500/20 hover:text-red-300 disabled:opacity-50"
                              >
                                {checkingTag === tag ? (
                                  <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-500 border-t-transparent" />
                                ) : (
                                  <svg
                                    viewBox="0 0 16 16"
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 fill-none stroke-current"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  >
                                    <path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.6 9h6.8l.6-9M6.75 7v4M9.25 7v4" />
                                  </svg>
                                )}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {pendingCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-950/80 p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-title"
            className="max-h-full w-full max-w-lg overflow-y-auto rounded-2xl border border-surface-800 bg-surface-900 p-6 shadow-2xl"
          >
            <h3 id="create-title" className="text-lg font-semibold text-white">
              Create this repository in {pendingCreate.registry.name}?
            </h3>
            <p className="mt-3 break-all rounded-lg border border-surface-800 bg-surface-950 p-3 font-mono text-sm text-surface-200">
              {pendingCreate.repo}
            </p>
            <p className="mt-4 text-sm text-slate-300">
              It wasn't found, or your docker login can't read it. Check the spelling before you continue. If you create
              it:
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-300">
              <li>
                The app uploads a tiny placeholder image, because a docker login can't create an empty repository. The
                placeholder stays there until you delete it.
              </li>
              <li>OCIR creates it as private, in the root compartment, if your account and permissions allow it.</li>
              <li>This app can't delete repositories. You'd need the Oracle Console to remove it.</li>
            </ul>
            <p className="mt-3 text-sm text-amber-200">
              If it already exists but you can't read it, the placeholder may be added to it. It uses a unique tag, so it
              won't replace an existing image.
            </p>
            <div className="mt-6 flex justify-end gap-2">
              <button
                autoFocus
                onClick={() => setPendingCreate(null)}
                disabled={creating}
                className="rounded-lg bg-surface-800 px-4 py-2 text-sm font-medium text-surface-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Don't create
              </button>
              <button
                onClick={confirmCreate}
                disabled={creating}
                className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white hover:bg-accent-500 disabled:opacity-50"
              >
                {creating ? 'Creating…' : 'Create repository'}
              </button>
            </div>
          </div>
        </div>
      )}

      {pending && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-950/80 p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-title"
            className="max-h-full w-full max-w-lg overflow-y-auto rounded-2xl border border-surface-800 bg-surface-900 p-6 shadow-2xl"
          >
            <h3 id="delete-title" className="text-lg font-semibold text-white">
              Delete this image from {pending.registry.name}?
            </h3>
            <p className="mt-2 break-all font-mono text-sm text-surface-200">{pending.repo}</p>
            <p className="mt-4 text-sm text-slate-300">
              {pending.image.tags.length === 1
                ? 'This tag will be removed:'
                : `${pending.image.tags.length} tags point to this image. All of them will be removed:`}
            </p>
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto rounded-lg border border-surface-800 bg-surface-950 p-3 font-mono text-sm text-red-200">
              {pending.image.tags.map((t) => (
                <li key={t} className="break-all">
                  {t}
                </li>
              ))}
            </ul>
            <p className="mt-3 break-all font-mono text-xs text-slate-500">{pending.image.digest}</p>
            <p className="mt-3 text-sm text-amber-200">
              This app can't undo the delete. Anything that still uses this image will no longer be able to pull it.
            </p>
            <div className="mt-6 flex justify-end gap-2">
              <button
                autoFocus
                onClick={() => setPending(null)}
                disabled={deleting}
                className="rounded-lg bg-surface-800 px-4 py-2 text-sm font-medium text-surface-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Keep image
              </button>
              <button
                onClick={confirmDelete}
                disabled={deleting}
                className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Delete image'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Dims the namespace, which is the same for every OCIR repository, so the name stands out. */
function RepoName({ repo, namespace }: { repo: string; namespace?: string }) {
  const prefix = namespace && repo.startsWith(`${namespace}/`) ? `${namespace}/` : '';
  return (
    <span className="min-w-0 break-words font-mono text-sm text-surface-200">
      {prefix && <span className="text-slate-500">{prefix}</span>}
      {/* On narrow screens, wrap after the namespace rather than in the middle of the name. */}
      <wbr />
      {repo.slice(prefix.length)}
    </span>
  );
}
