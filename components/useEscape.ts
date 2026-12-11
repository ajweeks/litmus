"use client";

// Escape closes or backs out of whatever is on top: a confirmation over Settings, a Settings
// sub-page, a dialog, the phone sidebar, an opened margin note. Each open layer registers here;
// one keypress goes only to the most recently opened, so it backs out one level at a time.

import { useEffect, useRef } from "react";

const layers: { current: () => void }[] = [];

function onKeyDown(e: KeyboardEvent) {
  // A control that used the key itself (or an IME composing text) keeps it.
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !layers.length) return;
  e.preventDefault();
  layers[layers.length - 1].current();
}

/** While `active`, Escape calls `onEscape`, unless a layer opened later is still open. */
export function useEscape(onEscape: () => void, active = true) {
  const handler = useRef(onEscape);
  useEffect(() => {
    handler.current = onEscape;
  });
  useEffect(() => {
    if (!active) return;
    const layer = { current: () => handler.current() };
    if (!layers.length) window.addEventListener("keydown", onKeyDown);
    layers.push(layer);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) window.removeEventListener("keydown", onKeyDown);
    };
  }, [active]);
}
