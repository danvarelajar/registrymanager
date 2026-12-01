/** Run worker over items with at most `limit` running at once. Results keep the input order. */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) || 0 }, () => run());
  await Promise.all(workers);
  return results;
}
