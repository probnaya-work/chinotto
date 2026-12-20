/**
 * The edge.
 *
 * One field. It is capture, and it is also find, and it is also how you go and stand in
 * march 2024 — not because those are modes it switches between, but because there is
 * nothing else to type into. `/` makes it find, a date makes it a destination, anything
 * else makes it a fragment. Nothing has to be chosen before typing, which is the whole
 * argument: capture is an action, not a form.
 *
 * Capture never waits. `⏎` clears the field before anything else happens, because the save
 * is local and cannot fail, and a field that sits there looking like it is asking
 * permission is a field that teaches you to hesitate.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { SpeakingBars } from "./Caret";
import { metaStyle } from "../../design/tiers";
import { anchorHint, parseAnchor, type ParsedAnchor } from "./anchors";
import { durationLabel } from "./format";
import { Verb } from "./Verb";

export interface CaptureProps {
  value: string;
  captureOnly?: boolean;
  onChange: (v: string) => void;
  onFind?: () => void;
  onLeaveFind?: () => void;

  /** Leave it. Rejecting is not possible: capture is local and cannot fail. */
  onLeave: (body: string) => void;
  /** A date phrase, resolved. `null` means "back to today". */
  onStand: (anchor: ParsedAnchor | null) => void;

  /**
   * Held `space` on an empty field, or the mouse on the hint.
   *
   * Only the press is here. The release is listened for on the window, in `useVoice`,
   * because it does not reliably arrive at whatever took the press.
   */
  onStartSpeaking?: () => void;
  /** The matching release on the original control; the window listener is the fallback. */
  onReleaseSpeaking?: () => void;
  speaking?: boolean;
  speakingLocked?: boolean;
  speakingSeconds?: number;
  /** Leave a hands-free recording with a second click. */
  onFinishSpeaking?: () => void;
  /** The live transcript, while speaking. */
  transcript?: string;

  /** Down-arrow out of the edge and into the record below. */
  onEnterRecord?: () => void;

  /** Find: how many the words matched, and the way to widen it. */
  findCount?: number;
  meaningOn?: boolean;
  onToggleMeaning?: () => void;

  /** A sentence the edge has to say — the microphone, once. */
  notice?: ReactNode;

  autoFocus?: boolean;
}

export function Capture({
  value,
  captureOnly = false,
  onChange,
  onFind,
  onLeaveFind,
  onLeave,
  onStand,
  onStartSpeaking,
  onReleaseSpeaking,
  speaking = false,
  speakingLocked = false,
  speakingSeconds = 0,
  onFinishSpeaking,
  transcript = "",
  onEnterRecord,
  findCount = 0,
  meaningOn = false,
  onToggleMeaning,
  notice,
  autoFocus = true,
}: CaptureProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    // preventScroll: focusing otherwise scrolls the field into view, which drags the whole
    // record back to the top every time you return to the edge.
    //
    // `speaking` is in here because the recording replaces the field rather than hiding it:
    // when it ends, this is a new element with nothing in it, and without this you would
    // have to click the edge before you could type into it again.
    if (!speaking && autoFocus) ref.current?.focus({ preventScroll: true });
  }, [autoFocus, speaking]);

  // The field grows downward with the text rather than scrolling inside a fixed box: long
  // material needs room, but capture never becomes a writing mode.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const isFind = !captureOnly && value.startsWith("/");
  const hasText = value.length > 0;
  const parsed = !captureOnly && hasText && !isFind ? parseAnchor(value) : undefined;
  const hint = anchorHint(parsed);

  /**
   * The drawn bar is the caret's resting form: it stands there when the field is empty and
   * unfocused, saying the record is waiting. The moment there is focus or text, the real
   * caret takes over and two carets would be one too many.
   */
  const showBar = !hasText && !focused;

  if (speaking) {
    return (
      <div>
        <div
          onMouseDown={speakingLocked ? onFinishSpeaking : undefined}
          style={{
            display: "flex",
            alignItems: "center",
            minHeight: "var(--capture-height)",
            gap: "26px",
            cursor: speakingLocked ? "pointer" : "default",
          }}
        >
          <SpeakingBars />
          <span style={{ fontSize: "var(--size-capture)", letterSpacing: "var(--track-capture)" }}>
            {durationLabel(speakingSeconds)}
          </span>
          <span style={{ ...metaStyle("var(--size-meta-lg)"), marginLeft: "auto" }}>
            {speakingLocked
              ? "hands-free · click or space to leave it · esc to drop"
              : "release to leave it · tap locks · esc to drop"}
          </span>
        </div>
        {/*
          What is being heard, as it is heard. In the transcript's own voice — italic, in
          the quieter ink — because these are not yet words you have written down.
        */}
        <div
          style={{
            marginTop: "14px",
            fontSize: "var(--size-d0)",
            lineHeight: 1.24,
            color: "var(--ink-far)",
            fontStyle: "italic",
            textWrap: "pretty",
            maxWidth: "820px",
            minHeight: "32px",
          }}
        >
          {transcript}
          <span style={{ color: "var(--ink-functional)" }}> …</span>
        </div>
      </div>
    );
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Hold space on an empty field to speak. `repeat` guards the key's own auto-repeat,
    // which would otherwise start a new recording sixty times a second.
    if (e.key === " " && !hasText && !e.repeat && onStartSpeaking) {
      e.preventDefault();
      onStartSpeaking();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const body = value.trim();
      // Find is a way of looking, not a thing to leave: return does nothing in it.
      if (!body || (!captureOnly && body.startsWith("/"))) return;
      const anchor = captureOnly ? undefined : parseAnchor(body);
      if (anchor !== undefined) {
        onChange("");
        onStand(anchor);
        return;
      }
      onChange("");
      onLeave(body);
      return;
    }
    if (e.key === "ArrowDown" && !hasText) {
      // Leaving the edge is how you reach the record's own keys (c, h, ⏎).
      e.preventDefault();
      onEnterRecord?.();
    }
    // `esc` is handled once, globally, so it always steps back by exactly one level.
  }

  function handleKeyUp(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== " " || hasText) return;
    e.preventDefault();
    onReleaseSpeaking?.();
  }

  return (
    <div>
      {onFind ? (
        <div style={{ display: "flex", justifyContent: "flex-end", ...metaStyle("var(--size-meta-lg)") }}>
          <Verb
            quiet
            aria-label={isFind ? "back to capture" : "Find in the Record"}
            onClick={() => {
              if (isFind) onLeaveFind?.(); else onFind();
              ref.current?.focus({ preventScroll: true });
            }}
            style={{ minHeight: 44, minWidth: 88, textAlign: "right" }}
          >
            {isFind ? "‹ capture · esc" : "find /"}
          </Verb>
        </div>
      ) : null}
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          minHeight: "var(--capture-height)",
          gap: "18px",
        }}
      >
        {showBar ? (
          <span
            onClick={() => ref.current?.focus()}
            style={{
              display: "inline-block",
              width: "var(--caret-width)",
              height: "var(--caret-height)",
              background: "var(--ink)",
              marginTop: "4px",
              flex: "none",
            }}
          />
        ) : null}
        <textarea
          ref={ref}
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          aria-label="Capture a thought"
          spellCheck={false}
          style={{
            flex: 1,
            width: "100%",
            resize: "none",
            border: "none",
            outline: "none",
            background: "transparent",
            color: "var(--ink)",
            font: "inherit",
            fontSize: "var(--size-capture)",
            lineHeight: 1.2,
            letterSpacing: "var(--track-capture)",
            caretColor: "var(--ink)",
            padding: 0,
            minHeight: "53px",
            overflow: "hidden",
          }}
        />

        {!hasText && onStartSpeaking ? (
          <span
            onMouseDown={onStartSpeaking}
            onMouseUp={onReleaseSpeaking}
            className="chinotto-verb chinotto-verb--quiet"
            style={{
              ...metaStyle("var(--size-meta-lg)"),
              // A quiet verb rather than a hint: it is the only way holding space to speak
              // is discoverable at all, and the design inks it accordingly.
              color: "var(--agency-quiet)",
              paddingTop: "22px",
              cursor: "pointer",
              userSelect: "none",
              whiteSpace: "nowrap",
            }}
          >
            ◌ hold space · tap locks
          </span>
        ) : null}

        {isFind && value.slice(1).trim().length > 0 ? (
          <span
            style={{
              ...metaStyle("var(--size-meta-lg)"),
              paddingTop: "22px",
              whiteSpace: "nowrap",
            }}
          >
            {findCount} in words ·{" "}
            <Verb onClick={() => onToggleMeaning?.()}>
              {meaningOn ? "in words only" : "also by meaning"}
            </Verb>{" "}
            · esc
          </span>
        ) : null}
      </div>

      {/*
        The hint row appears only while there is something to do with it. It occupies its
        line either way, so the first keystroke does not push the whole record down.
      */}
      <div
        aria-hidden={!hasText || isFind}
        style={{
          display: "flex",
          gap: "26px",
          marginTop: "6px",
          ...metaStyle("var(--size-meta-lg)"),
          color: "var(--ink-functional)",
          opacity: hasText && !isFind ? 1 : 0,
          transition: "opacity var(--settle) var(--ease)",
        }}
      >
        <span>⏎ leave it</span>
        <span>⇧⏎ new line</span>
        <span>esc drop it</span>
        <span style={{ marginLeft: "auto" }}>{hint}</span>
      </div>

      {notice ? (
        <div
          style={{
            display: "flex",
            gap: "var(--gutter-gap)",
            marginTop: "8px",
            fontSize: "var(--size-utility-2)",
            lineHeight: 1.4,
            color: "var(--ink-far)",
            fontVariationSettings: "'wdth' 92",
          }}
        >
          <span style={{ width: "var(--gutter-width)", flex: "none" }} />
          <div>{notice}</div>
        </div>
      ) : null}
    </div>
  );
}
