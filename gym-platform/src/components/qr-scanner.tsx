"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };
type DetectorCtor = new (opts: { formats: string[] }) => Detector;

/**
 * Camera QR scanner for the kiosk. Reads a code with the browser's built-in
 * detector when it has one, otherwise with jsQR, then puts the text into the
 * named input of the surrounding form and submits it. The camera only runs
 * while the panel is open, and the picture never leaves the device.
 */
export function QrScanner({ inputName, label = "Scan with camera" }: { inputName: string; label?: string }) {
  const [on, setOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const stream = useRef<MediaStream | null>(null);

  const stop = useCallback(() => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    setOn(false);
  }, []);

  useEffect(() => {
    if (!on) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const submit = (text: string) => {
      const form = holder.current?.closest("form");
      const input = form?.querySelector<HTMLInputElement>(`input[name="${inputName}"]`);
      if (!form || !input) return;
      input.value = text;
      stop();
      form.requestSubmit();
    };
    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("no-camera-api");
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (cancelled) { s.getTracks().forEach((t) => t.stop()); return; }
        stream.current = s;
        const v = video.current!;
        v.srcObject = s;
        await v.play();
        const Native = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
        const native = Native ? new Native({ formats: ["qr_code"] }) : null;
        const jsqr = native ? null : (await import("jsqr")).default;
        const canvas = document.createElement("canvas");
        const tick = async () => {
          if (cancelled) return;
          let text: string | null = null;
          if (v.readyState >= 2 && v.videoWidth > 0) {
            try {
              if (native) text = (await native.detect(v))[0]?.rawValue ?? null;
              else if (jsqr) {
                const w = Math.min(640, v.videoWidth), h = Math.round((w / v.videoWidth) * v.videoHeight);
                canvas.width = w; canvas.height = h;
                const g = canvas.getContext("2d", { willReadFrequently: true })!;
                g.drawImage(v, 0, 0, w, h);
                text = jsqr(g.getImageData(0, 0, w, h).data, w, h)?.data ?? null;
              }
            } catch { /* a bad frame: try the next one */ }
          }
          if (text) submit(text.trim());
          else timer = setTimeout(tick, 200);
        };
        void tick();
      } catch (e) {
        const name = e instanceof Error ? e.name : "";
        setError(name === "NotAllowedError" ? "Camera access was blocked. Allow the camera for this site, or type your name." : "No camera available here. Type your name instead.");
        stop();
      }
    })();
    return () => { cancelled = true; if (timer) clearTimeout(timer); stream.current?.getTracks().forEach((t) => t.stop()); stream.current = null; };
  }, [on, inputName, stop]);

  return (
    <div ref={holder} className="mt-3 text-center" data-qr-scanner>
      {on ? (
        <div>
          <video ref={video} playsInline muted className="mx-auto aspect-square w-full max-w-xs rounded-2xl border-2 border-brand bg-black object-cover" aria-label="Camera preview. Hold your QR code in front of the camera." />
          <button type="button" onClick={stop} className="mt-3 min-h-11 rounded-lg border border-line px-5 font-semibold">Stop camera</button>
        </div>
      ) : (
        <button type="button" onClick={() => { setError(null); setOn(true); }} className="min-h-14 rounded-2xl bg-brand px-6 text-lg font-bold text-brand-fg">{label}</button>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-warn">{error}</p>}
    </div>
  );
}
