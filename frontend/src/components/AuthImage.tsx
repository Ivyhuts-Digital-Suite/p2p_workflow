import { ImgHTMLAttributes, useEffect, useState } from 'react';
import { fetchImage } from '../api/services';

/**
 * An image that may be served only to signed-in users. Stored images (data URLs) show as they are; a photo
 * kept in Google Drive comes from the API, which needs the sign-in token, so it is fetched and shown from memory.
 */
export function AuthImage({ src, alt, ...rest }: ImgHTMLAttributes<HTMLImageElement> & { src: string }) {
  const protectedPath = src.startsWith('/api/');
  const [url, setUrl] = useState<string | null>(protectedPath ? null : src);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!protectedPath) {
      setUrl(src);
      return;
    }
    let live = true;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    fetchImage(src)
      .then((blob) => {
        if (!live) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, protectedPath]);

  if (failed) return <span className="muted small">Photo unavailable</span>;
  if (!url) return <span className="muted small">Loading photo…</span>;
  return <img src={url} alt={alt} {...rest} />;
}
