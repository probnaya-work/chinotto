export const IS_WINDOWS = typeof navigator !== "undefined" &&
  (/^Win/i.test(navigator.platform) || /\bWindows\b/i.test(navigator.userAgent));

export const DESKTOP_DEVICE = IS_WINDOWS ? "this PC" : "this mac";
export const DESKTOP_MODIFIER = IS_WINDOWS ? "Ctrl+" : "⌘";
