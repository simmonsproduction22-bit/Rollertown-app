"use client";
import { useEffect } from "react";

/** Turns on the offline support in /sw.js. Does nothing where service workers aren't available. */
export function RegisterServiceWorker() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => { /* offline support is optional */ });
  }, []);
  return null;
}
