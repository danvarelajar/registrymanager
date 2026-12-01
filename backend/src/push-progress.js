const SPEED_WINDOW_MS = 5000;
const SHORT_ID = 12;

/** Bytes per second over the last few seconds. */
export function createSpeedMeter(now = Date.now) {
  const samples = [];
  return (bytes) => {
    const t = now();
    // A retried layer starts again from zero; measure from there.
    if (samples.length && bytes < samples[samples.length - 1].bytes) samples.length = 0;
    samples.push({ t, bytes });
    while (samples.length > 2 && t - samples[0].t > SPEED_WINDOW_MS) samples.shift();
    const elapsed = t - samples[0].t;
    return elapsed >= 1000 ? Math.round(((bytes - samples[0].bytes) / elapsed) * 1000) : undefined;
  };
}

/**
 * Turns Docker push events into one overall byte count.
 *
 * Docker only reports a layer's size once that layer starts uploading, so a total built from
 * events alone keeps growing and the bar jumps backwards. layerSizes (digest -> bytes, from the
 * tar) supplies the full total up front. Docker's layer ids are the first 12 characters of those
 * digests with the containerd image store. Other stores use different ids, and then the total
 * falls back to the sizes in the events.
 */
export function createUploadTracker(layerSizes = {}) {
  const expected = new Map(
    Object.entries(layerSizes).map(([digest, size]) => [digest.slice(0, SHORT_ID), size])
  );
  const layers = new Map();
  let matched = false;

  return {
    /** Returns true when the event changed the totals. */
    update(event) {
      const { id, status, progressDetail } = event || {};
      if (!id || !status) return false;
      const layer = layers.get(id) || { current: 0, total: expected.get(id) || 0, sent: 0 };

      if (status === 'Pushing') {
        if (progressDetail?.total > 0) layer.total = progressDetail.total;
        layer.current = progressDetail?.current || 0;
        // Docker can report slightly more than the total.
        if (layer.total) layer.current = Math.min(layer.current, layer.total);
        layer.sent = layer.current;
      } else if (status === 'Pushed') {
        layer.current = layer.total;
        layer.sent = layer.total;
      } else if (/^(Layer already exists|Mounted from)/.test(status)) {
        // Done, but nothing was uploaded, so it must not count towards the speed.
        layer.current = layer.total;
      } else {
        return false;
      }

      if (expected.has(id)) matched = true;
      layers.set(id, layer);
      return true;
    },

    totals() {
      let current = 0;
      let total = 0;
      let sent = 0;
      for (const layer of layers.values()) {
        current += layer.current;
        total += layer.total;
        sent += layer.sent;
      }
      if (matched) {
        for (const [id, size] of expected) if (!layers.has(id)) total += size;
      }
      return { current, total, sent };
    },
  };
}
