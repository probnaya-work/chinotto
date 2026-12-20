/**
 * Settings — the instrument's own register.
 *
 * It replaces the column; it never wraps it. `esc` goes back to the edge.
 *
 * Utility surfaces may be conventional, but they use the record's type, colour, spacing and
 * verbs. Text verbs, not switches. No cards, no toggles, no modal dialogs — everything that
 * needs explaining expands in place, including the two-step account deletion, because a
 * dialog would be the only object in the product that stops you doing anything else.
 */

import { useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { metaStyle } from "../../design/tiers";
import { Mark } from "./Mark";
import {
  ZOOM_STEP,
  textScaleLabel,
  type Appearance,
} from "../../lib/appearance";
import { Verb } from "./Verb";
import { DESKTOP_DEVICE, DESKTOP_MODIFIER, IS_WINDOWS } from "../../lib/desktopPlatform";

export type MicrophoneState = "granted" | "ask" | "denied";

export interface SettingsProps {
  version: string;
  protection?: { enabled: boolean; busy: boolean; error: string | null; onToggle: () => void };

  /** One status sentence, and the verb that opens the sync surface. */
  syncLine: string;
  syncVerb: "set up" | "manage" | "fix";
  onOpenSync: () => void;
  /** The account section exists only once sync knows who you are. */
  hasAccount: boolean;

  microphone: MicrophoneState;
  onOpenSystemSettings: () => void;
  onTryMenuBar: () => void;

  appearance: Appearance;
  onAppearance: (a: Appearance) => void;
  liftContrast: boolean;
  onLiftContrast: (on: boolean) => void;

  textScale: number;
  onTextScale: (percent: number) => void;

  iconVariant: "dark" | "light";
  onIconVariant: (v: "dark" | "light") => void;

  onExport: () => void;
  restoreContent?: ReactNode;
  exportNote: string;
  backupLine: string;
  onBackUpNow: () => void;

  analyticsOn: boolean;
  onAnalytics: (on: boolean) => void;

  updateLine: string;
  updateVerb: string | null;
  onUpdate: () => void;

  googleAccount?: boolean;
  onDeleteAccount: () => Promise<boolean | void> | boolean | void;
  onLeave: () => void;
}

export function Settings(props: SettingsProps) {
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [del, setDel] = useState<"idle" | "armed" | "deleting" | "done">("idle");
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function deleteAccount() {
    setDel("deleting");
    setDeleteError(null);
    try {
      setDel(await props.onDeleteAccount() === false ? "armed" : "done");
    } catch (failure) {
      setDeleteError(failure instanceof Error ? failure.message : "The cloud account could not be deleted.");
      setDel("armed");
    }
  }

  const micLine =
    props.microphone === "denied"
      ? "not allowed by the mac."
      : props.microphone === "ask"
        ? "the mac hasn’t been asked yet · it asks the first time you hold space."
        : "allowed.";

  return (
    <div>
      <div style={{ ...metaStyle(), display: "flex", justifyContent: "space-between" }}>
        <Verb quiet onClick={props.onLeave} style={{ cursor: "pointer" }}>
          ‹ back to the edge · esc
        </Verb>
        <span>settings · {DESKTOP_DEVICE}</span>
      </div>

      <div
        style={{
          marginTop: "34px",
          paddingLeft: "var(--indent)",
          maxWidth: "var(--settings-measure)",
          display: "flex",
          flexDirection: "column",
          gap: "var(--utility-section-gap)",
          fontSize: "var(--size-utility)",
          lineHeight: 1.45,
          color: "var(--ink-near)",
          fontVariationSettings: "'wdth' 94",
          textWrap: "pretty",
        }}
      >
        <Row label="sync">
          <div>
            {props.syncLine}{" "}
            <Verb onClick={props.onOpenSync}>
              {props.syncVerb} ›
            </Verb>
          </div>
        </Row>

        <Row label="from anywhere">
          <Stack>
            {!IS_WINDOWS ? <div>
              menu bar · click the chinotto mark for a small field over whatever you’re doing.{" "}
              <Verb onClick={props.onTryMenuBar}>try it</Verb>
            </div> : null}
            <div>
              capture · <Key>{IS_WINDOWS ? "Ctrl+Shift+K" : "⌘⇧K"}</Key> opens the main window, ready to type.
            </div>
            {!IS_WINDOWS ? <><div>
              voice · hold <Key>space</Key> at the edge, or <Key>⌥space</Key> anywhere on the
              mac. tap locks; <Key>esc</Key> drops.
            </div></> : null}
            {!IS_WINDOWS ? <div style={{ color: "var(--ink-far)" }}>
              microphone · {micLine}{" "}
              {props.microphone === "denied" ? (
                <Verb onClick={props.onOpenSystemSettings}>
                  open system settings ›
                </Verb>
              ) : null}
            </div> : null}
          </Stack>
        </Row>

        {props.protection ? <Row label="device protection"><Stack>
          <div>macOS authentication · {props.protection.enabled ? 'on' : 'off'}</div>
          <div>{props.protection.error ?? 'protect reading. capture stays open. this does not encrypt the database or exported copies.'}</div>
          <Verb disabled={props.protection.busy} onClick={props.protection.onToggle}>
            {props.protection.busy ? 'authenticating…' : props.protection.enabled ? 'turn off ›' : 'turn on ›'}
          </Verb>
        </Stack></Row> : null}

        <Row label="appearance">
          <Stack>
            <div style={{ display: "flex", gap: "22px", alignItems: "baseline" }}>
              {(["system", "light", "dark"] as const).map((id) => (
                <Verb
                  key={id}
                  ambient
                  onClick={() => props.onAppearance(id)}
                  aria-label={`appearance: ${id}`}
                  style={{
                    fontSize: "var(--size-utility)",
                    color: props.appearance === id ? "var(--ink)" : "var(--meta)",
                    // The word stays material; the rule under it is the choice, so it is
                    // drawn in agency.
                    boxShadow: props.appearance === id ? "inset 0 -2px var(--agency)" : "none",
                    paddingBottom: "3px",
                  }}
                >
                  {id}
                </Verb>
              ))}
            </div>
            <Secondary>
              {props.appearance === "system"
                ? (IS_WINDOWS ? "follows Windows appearance." : "follows macOS appearance.")
                : props.appearance === "light"
                  ? "a warm field, graphite words. the same distances, with softer lines."
                  : "the ink field, always."}
            </Secondary>
            <div style={{ color: "var(--ink-far)" }}>
              lift contrast in bright light · <Key>{props.liftContrast ? "on" : "off"}</Key> ·{" "}
              <Verb onClick={() => props.onLiftContrast(!props.liftContrast)}>
                {props.liftContrast ? "turn off" : "turn on"}
              </Verb>
            </div>
          </Stack>
        </Row>

        <Row label="text">
          <div style={{ display: "flex", gap: "22px", alignItems: "baseline" }}>
            <Verb onClick={() => props.onTextScale(props.textScale - ZOOM_STEP)}>
              smaller {DESKTOP_MODIFIER}−
            </Verb>
            <Verb onClick={() => props.onTextScale(props.textScale + ZOOM_STEP)}>
              larger {DESKTOP_MODIFIER}+
            </Verb>
            <span style={{ color: "var(--meta)" }}>{textScaleLabel(props.textScale)}</span>
          </div>
        </Row>

        {!IS_WINDOWS ? <Row label="dock icon">
          <Stack gap="12px">
            <div style={{ display: "flex", gap: "20px", alignItems: "flex-end" }}>
              {(["dark", "light"] as const).map((id) => (
                <Verb
                  key={id}
                  ambient
                  onClick={() => props.onIconVariant(id)}
                  aria-label={`dock icon: ${id}`}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "9px",
                    alignItems: "center",
                  }}
                >
                  <span
                    style={{
                      width: 56,
                      height: 56,
                      borderRadius: 13,
                      background: id === "dark" ? "#141416" : "#f2f1ec",
                      border:
                        props.iconVariant === id
                          ? "1px solid var(--agency)"
                          : `1px solid ${id === "dark" ? "#2a2a2e" : "#c9c9c6"}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      boxSizing: "border-box",
                    }}
                  >
                    <Mark size={35} ink={id === "dark" ? "#d4d3ce" : "#1b1b1d"} appIcon />
                  </span>
                  <span
                    style={{
                      ...metaStyle(),
                      color: props.iconVariant === id ? "var(--ink)" : "var(--meta)",
                    }}
                  >
                    {id}
                  </span>
                </Verb>
              ))}

              {/*
                The two rungs the system draws for itself. Shown at their real size, because
                the only way to get the ladder wrong is to pick the wrong rung and a preview
                that scales one drawing would hide exactly that.
              */}
              <div
                style={{
                  display: "flex",
                  gap: "14px",
                  alignItems: "center",
                  paddingBottom: "26px",
                  marginLeft: "8px",
                }}
              >
                <span
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 7,
                    background: "#141416",
                    border: "1px solid #2a2a2e",
                    boxSizing: "border-box",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Mark size={20} ink="#d4d3ce" />
                </span>
                <span
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    background: "#141416",
                    border: "0.5px solid #3a3a40",
                    boxSizing: "border-box",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Mark size={11} ink="#d4d3ce" />
                </span>
                <span style={metaStyle("var(--size-meta-lg)")}>
                  as finder and spotlight draw it
                </span>
              </div>
            </div>
            <Secondary>
              the menu bar keeps its own glyph — one dot, black on transparent, tinted by the
              system.
            </Secondary>
          </Stack>
        </Row> : null}

        <Row label="the record">
          <Stack>
            <div>
              your record lives on {DESKTOP_DEVICE}.{" "}
              <Verb onClick={props.onExport}>
                export it ›
              </Verb>{" "}
              <span style={{ color: "var(--meta)" }}>
                text, history and original audio. anyone with the ZIP can read it. restored text syncs if sync is on. {props.exportNote}
              </span>
            </div>
            {props.restoreContent}
            <div>
              a backup is made each time chinotto opens · last {props.backupLine} ·{" "}
              <Verb onClick={props.onBackUpNow}>
                back up now
              </Verb>
            </div>
          </Stack>
        </Row>

        <Row label="privacy">
          <Stack>
            <div>
              local by default. optional sync stores words, dates, lines and wording history
              in the cloud for your signed-in devices. original audio stays out of sync. sharing a link makes a separate copy available to anyone with it until expiry or revocation.
            </div>
            <div>
              anonymous usage · <Key>{props.analyticsOn ? "on" : "off"}</Key> ·{" "}
              <Verb onClick={() => props.onAnalytics(!props.analyticsOn)}>
                {props.analyticsOn ? "turn off" : "turn on"}
              </Verb>{" "}
              · <Verb onClick={() => setPrivacyOpen((o) => !o)}>
                {privacyOpen ? "hide" : "what usage data is sent?"}
              </Verb>
            </div>
            <div><Verb onClick={() => void openUrl("https://getchinotto.app/privacy")}>privacy policy ›</Verb></div>
            {privacyOpen ? (
              <Secondary>
                actions and counts, device language, screen size, app version and a temporary session ID.
                your words, searches and account details are excluded.
                off unless you turn it on.
              </Secondary>
            ) : null}
          </Stack>
        </Row>

        <Row label="keys">
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "130px minmax(0, 1fr)",
              gap: "7px 18px",
              fontSize: "var(--size-utility-2)",
              lineHeight: 1.4,
              fontVariationSettings: "'wdth' 92",
            }}
          >
            {KEYS.map(([key, what]) => (
              <Fragment2 key={key}>
                <Key>{key}</Key>
                <span>{what}</span>
              </Fragment2>
            ))}
          </div>
        </Row>

        {props.hasAccount || del === "done" ? (
          <Row label="account">
            <Stack>
              <div>your synced record and connected devices belong to this account.</div>
              {del === "idle" ? (
                <div>
                  <Verb quiet onClick={() => setDel("armed")}>delete the cloud account ›</Verb>
                </div>
              ) : null}
              {del === "armed" || del === "deleting" ? (
                <div
                  style={{
                    fontSize: "var(--size-utility-2)",
                    lineHeight: 1.45,
                    color: "var(--ink-far)",
                    borderLeft: "2px solid var(--faint)",
                    paddingLeft: "18px",
                    fontVariationSettings: "'wdth' 92",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <span>
                    your cloud Record and contacts will be deleted. local copies on {DESKTOP_DEVICE}
                    and other devices, exports and copies sent to others stay. cancel subscriptions separately in your store. {props.googleAccount
                      ? "Google will ask you to sign in once more."
                      : "Apple will ask you to sign in once more."}
                  </span>
                  <span>
                    <Verb
                      quiet
                      disabled={del === "deleting"}
                      onClick={() => void deleteAccount()}
                    >
                      {del === "deleting" ? "waiting for account deletion…" : "delete for good"}
                    </Verb>{" "}
                    ·{" "}
                    <Verb disabled={del === "deleting"} onClick={() => {
                      setDeleteError(null);
                      setDel("idle");
                    }}>
                      keep it
                    </Verb>
                  </span>
                  {deleteError ? <span role="alert">{deleteError}</span> : null}
                </div>
              ) : null}
              {del === "done" ? (
                <div style={{ color: "var(--ink-far)" }}>
                  the cloud account is gone. the record here is untouched.
                </div>
              ) : null}
            </Stack>
          </Row>
        ) : null}

        <Row label="about">
          <Stack gap="14px">
            <div style={{ display: "flex", alignItems: "center", gap: "13px" }}>
              <Mark size={30} />
              <span
                style={{
                  fontSize: "var(--size-wordmark)",
                  letterSpacing: "var(--track-wordmark)",
                  fontVariationSettings: "'wdth' 96",
                  fontWeight: 500,
                  color: "var(--ink)",
                  lineHeight: 1,
                }}
              >
                chinotto
              </span>
            </div>
            <div>
              {props.version} · <span style={{ color: "var(--meta)" }}>{props.updateLine}</span>{" "}
              {props.updateVerb ? (
                <Verb onClick={props.onUpdate}>
                  {props.updateVerb} ›
                </Verb>
              ) : null}
            </div>
            <div style={{ color: "var(--meta)" }}>
              <Verb onClick={() => void openUrl("https://getchinotto.app/manifesto")}>
                the manifesto ↗
              </Verb>{" "}
              · getchinotto.app
            </div>
            {/* A colophon, not part of the Chinotto lockup: the instrument keeps its own name. */}
            <div
              style={{
                borderTop: "1px solid var(--rule)",
                marginTop: "28px",
                paddingTop: "18px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "16px",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                <span
                  style={{
                    fontSize: "9px",
                    fontVariationSettings: "'wdth' 76",
                    letterSpacing: "0.12em",
                    color: "var(--ink-far)",
                  }}
                >
                  AN INSTRUMENT BY
                </span>
                <span
                  style={{
                    fontSize: "17px",
                    lineHeight: 1,
                    fontVariationSettings: "'wdth' 76",
                    letterSpacing: "0.11em",
                    color: "var(--ink)",
                  }}
                >
                  PROBNAYA
                </span>
              </div>
              <span
                style={{
                  flex: 1,
                  textAlign: "right",
                  fontSize: "9px",
                  lineHeight: 1.35,
                  fontVariationSettings: "'wdth' 76",
                  letterSpacing: "0.08em",
                  color: "var(--ink-far)",
                }}
              >
                INDEPENDENT COMPUTATIONAL
                <br />
                LABORATORY
              </span>
            </div>
          </Stack>
        </Row>
      </div>
    </div>
  );
}

const KEYS: [string, ReactNode][] = [
  ["⏎", "leave it"],
  ["⇧⏎", "new line"],
  ["esc", "drop it · step back"],
  ...(!IS_WINDOWS ? [
    ["space, held", "speak"],
    ["space, tapped", "speak hands-free · tap again to leave it"],
  ] as [string, ReactNode][] : []),
  ["/", "find"],
  ["a date", "stand there — “march 2024”, “2019”, “today”"],
  ["↓", "into the record · c continue · h hold"],
  [`${DESKTOP_MODIFIER}Z`, "bring back what you removed"],
  [IS_WINDOWS ? "Ctrl+Shift+K" : "⌘⇧K", "capture from anywhere"],
  ...(!IS_WINDOWS ? [["⌥space", "speak from anywhere"]] as [string, ReactNode][] : []),
  [`${DESKTOP_MODIFIER}+ ${DESKTOP_MODIFIER}−`, "text size"],
  [`${DESKTOP_MODIFIER},`, "settings"],
];

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      className="chinotto-utility-row"
      style={{
        display: "grid",
        gridTemplateColumns: "var(--utility-label-width) minmax(0, 1fr)",
        gap: "var(--utility-gap)",
      }}
    >
      <div
        style={{
          ...metaStyle("var(--size-meta-sm)"),
          color: "var(--agency-quiet)",
          fontWeight: "var(--agency-weight)",
          letterSpacing: "var(--track-tier-label)",
          textTransform: "uppercase",
          paddingTop: "6px",
        }}
      >
        {label}
      </div>
      <div>{children}</div>
    </div>
  );
}

function Stack({ children, gap = "10px" }: { children: ReactNode; gap?: string }) {
  return <div style={{ display: "flex", flexDirection: "column", gap }}>{children}</div>;
}

function Secondary({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        fontSize: "var(--size-utility-2)",
        color: "var(--meta)",
        lineHeight: 1.45,
        fontVariationSettings: "'wdth' 92",
      }}
    >
      {children}
    </div>
  );
}

/** A key, or the current value of a setting: both are things the product states, not verbs. */
function Key({ children }: { children: ReactNode }) {
  return (
    <span style={{ color: "var(--agency-quiet)", fontWeight: "var(--agency-weight)" }}>
      {children}
    </span>
  );
}


/** Keys render as two grid cells, so they need a fragment with a key on it. */
function Fragment2({ children }: { key: string; children: ReactNode }) {
  return <>{children}</>;
}
