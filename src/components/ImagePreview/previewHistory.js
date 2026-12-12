import { useEffect, useEffectEvent } from 'react';

export function registerPreviewHistory(target, onClose) {
  const { history } = target;
  const id = crypto.getRandomValues(new Uint32Array(2)).join('-');
  let disposed = false;
  const handleBack = () => {
    disposed = true;
    target.removeEventListener('popstate', handleBack);
    onClose();
  };

  // StrictMode can tear down the first effect before the preview is shown.
  queueMicrotask(() => {
    if (disposed) return;
    try {
      history.pushState({ ...history.state, cherryImagePreview: id }, '');
    } catch {
      // Browsers can restrict history writes. Keep the normal close controls usable.
      return;
    }
    target.addEventListener('popstate', handleBack);
  });

  return () => {
    if (disposed) return;
    disposed = true;
    target.removeEventListener('popstate', handleBack);
    if (history.state?.cherryImagePreview === id) history.back();
  };
}

// Keep this in the parent because switching images remounts the keyed viewer.
export function usePreviewHistory(open, onClose) {
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (open) return registerPreviewHistory(window, () => close());
  }, [open]);
}
