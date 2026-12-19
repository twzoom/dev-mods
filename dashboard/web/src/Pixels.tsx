import { useEffect, useRef } from 'react';
import type { Picture } from './art';

/** A picture on a canvas of its own size; styles scale it up with hard pixel edges. */
export function Pixels({ picture, className }: { picture: Picture; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, picture.width, picture.height);
    picture.data.forEach((index, at) => {
      if (!index) return;
      context.fillStyle = picture.colors[index - 1];
      context.fillRect(at % picture.width, Math.floor(at / picture.width), 1, 1);
    });
  }, [picture]);
  return <canvas ref={canvas} className={className} width={picture.width} height={picture.height} aria-hidden="true" />;
}
