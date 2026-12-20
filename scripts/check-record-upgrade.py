"""Verify an upgrade in a disposable profile created by the previous app."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import wave

mode, database, baseline = sys.argv[1:]
db = Path(database).resolve(strict=True)
snapshot = Path(baseline)
audio = db.parent / "audio" / "upgrade-check.wav"
conn = sqlite3.connect(db)
conn.execute("PRAGMA foreign_keys=ON")

if mode == "seed":
    if snapshot.exists() or audio.exists() or any(
        conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
        for table in ("fragments", "entries")
    ):
        raise RuntimeError("Only a new, empty test Record can be seeded")
    audio.parent.mkdir(exist_ok=True)
    with wave.open(str(audio), "wb") as w:
        w.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        w.writeframes(bytes(16000))
    with conn:
        for i, body in enumerate(("  После дождя\nA second line\n", "Continuación 🍊", "Voice note")):
            key = f"upgrade-{i}"
            date = f"2026-10-12T12:0{i}:00Z"
            conn.execute("INSERT INTO entries(id,text,created_at,updated_at) VALUES (?,?,?,?)",
                         (key, body, date, date))
            conn.execute("INSERT INTO fragments(id,body,captured_at,capture_method,capture_origin) VALUES (?,?,?,?,'desktop')",
                         (key, body, date, "voice" if i == 2 else "typed"))
        now = "2026-10-12T12:05:00Z"
        conn.execute("UPDATE fragments SET correction_count=1, corrected_at=? WHERE id='upgrade-0'", (now,))
        conn.execute("INSERT INTO fragment_revisions(fragment_id,body,superseded_at,revision_index) VALUES ('upgrade-0','Original wording',?,1)", (now,))
        conn.execute("INSERT INTO continuations(fragment_id,continues_id,linked_at,origin) VALUES ('upgrade-1','upgrade-0',?,'explicit')", (now,))
        conn.execute("INSERT INTO holds(fragment_id,held_at) VALUES ('upgrade-1',?)", (now,))
        conn.execute("INSERT INTO voice_captures(fragment_id,audio_path,duration_ms,recorded_at) VALUES ('upgrade-2',?,1000,?)", (str(audio),now))
        if not conn.execute("SELECT id FROM this_device").fetchone():
            conn.execute("INSERT INTO this_device(id,name,created_at) VALUES ('qa-320','QA',?)", (now,))
elif mode != "verify":
    raise ValueError(mode)

if conn.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or conn.execute("PRAGMA foreign_key_check").fetchall():
    raise RuntimeError("Failed SQLite integrity check")
data = {"audio": hashlib.sha256(audio.read_bytes()).hexdigest()}
for table, cols in (
    ("fragments","id,body,captured_at,capture_method,corrected_at,correction_count,removed_at"),
    ("fragment_revisions","fragment_id,body,superseded_at,revision_index"),
    ("entries","id,text,created_at"), ("holds","fragment_id,held_at,released_at"),
    ("voice_captures","fragment_id,audio_path,duration_ms,recorded_at,audio_missing"),
    ("continuations","fragment_id,continues_id,linked_at,origin"), ("this_device","id,created_at")
):
    data[table] = [list(row) for row in conn.execute(f"SELECT {cols} FROM {table} ORDER BY 1")]
conn.close()
if mode == "seed":
    snapshot.write_text(json.dumps(data),encoding="utf-8")
else:
    expected = json.loads(snapshot.read_text(encoding="utf-8"))
    changed = [key for key, value in data.items() if expected[key] != value]
    if changed:
        raise RuntimeError(f"Upgrade changed {changed}")
print(mode, "OK: three thoughts, whitespace, dates, revision, continuation, hold, audio, device and SQLite")
