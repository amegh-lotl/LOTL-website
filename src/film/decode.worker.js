/**
 * Pixel decoding stays off the renderer main thread. The FrameStore transfers a copy of the encoded bytes it
 * holds; the short-lived Blob is only a container for createImageBitmap, and the store recycles this worker
 * after a bounded number of jobs so those containers cannot pile up between garbage collections.
 */
self.postMessage({ ready: true });
self.onmessage = async ({ data: { id, buffer, type } }) => {
  try {
    const bitmap = await createImageBitmap(new Blob([buffer], { type }));
    self.postMessage({ id, bitmap }, [bitmap]);
  } catch (error) {
    self.postMessage({ id, error: error?.message || 'Frame decode failed' });
  }
};
