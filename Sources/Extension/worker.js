// CloverFork engine worker: runs the search off the page's main thread so a
// deep analysis never freezes the UI.
importScripts("engine.js");

self.onmessage = (e) => {
  const { id, fen, depth, history } = e.data || {};
  if (!id) return;
  try {
    const result = self.StqrEngine.analyzeFen(fen, depth, history);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
