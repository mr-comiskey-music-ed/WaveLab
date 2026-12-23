import { useEffect, useRef, useState } from 'react';
import { codeMark, decodeSubmission, decodeSubmissionForGrading, LOOKS_LIKE_CODE, Submission } from '../lib/codec';
import { readSlot, writeSlot } from '../lib/persist';
import type { Review } from '../lib/review';
import type { Results } from '../lib/stations';
import { CAPSTONE_BRIEFS, CAPSTONE_PITCHES, overallScore, stationScore, StationId, STATIONS } from '../lib/stations';
import { capstoneAmps, capstoneComplete, playCapstoneNote, riffRange, startRiff } from '../lib/capstone';
import { copyText } from '../lib/copyText';
import { ClassQuestions } from './ClassQuestions';
import { StudentReview } from './StudentReview';
import { HarmonicBars } from './HarmonicBars';
import { Piano } from './Piano';
import { LoopButton, PlayButton } from './ui';

const AUTO = STATIONS.filter((s) => s.auto);

interface Entry {
  id: number;
  sub: Submission;
  overall: number | null;
  duplicateName: boolean;
  /** Worth a second look (teacher only, never part of a grade), in plain words. */
  flags: string[];
}

const fmtDate = (ms: number) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const fmtMinutes = (a: number, b: number) => {
  if (!a || !b || b <= a) return '';
  const m = Math.round((b - a) / 60000);
  return m < 1 ? 'under a minute' : m >= 120 ? `${Math.round(m / 60)} hours` : `${m} min`;
};

async function parse(text: string) {
  const seen = new Set<string>();
  const jobs: { token: string; label: string }[] = [];
  // How often each exact code was pasted, and next to which names: two students turning in one code looks like this.
  const pasted = new Map<string, number>();
  const pastedBy = new Map<string, Set<string>>();
  for (const line of text.split(/\r?\n/)) {
    const tokens = line.split(/[\s,;"'|]+/).filter(Boolean);
    const codes = tokens.filter((t) => LOOKS_LIKE_CODE.test(t));
    const label = tokens
      .filter((t) => !codes.includes(t))
      .join(' ')
      .slice(0, 40)
      .replace(/[.\s]+$/, '');
    for (const token of codes) {
      pasted.set(token, (pasted.get(token) ?? 0) + 1);
      if (label) pastedBy.set(token, (pastedBy.get(token) ?? new Set<string>()).add(label));
      if (seen.has(token)) continue;
      seen.add(token);
      jobs.push({ token, label });
    }
  }
  const decoded = await Promise.all(jobs.map((j) => decodeSubmissionForGrading(j.token)));
  const entries: Entry[] = [];
  const unreadable: string[] = [];
  const nameByMark = new Map<string, string>();
  decoded.forEach((r, i) => {
    if (!r) return void unreadable.push(jobs[i].label || `code starting ${jobs[i].token.slice(0, 10)}…`);
    const d = r.sub;
    const flags: string[] = [];
    if (r.edited) flags.push('Edited or damaged: this code fails its check, so it may have been changed by hand');
    const times = pasted.get(jobs[i].token) ?? 1;
    const by = [...(pastedBy.get(jobs[i].token) ?? [])];
    if (times > 1) flags.push(`This exact code was pasted ${times} times${by.length > 1 ? ` (next to ${by.join(' and ')})` : ''}: two students may have turned in the same code`);
    nameByMark.set(codeMark(jobs[i].token), d.name);
    entries.push({ id: entries.length, sub: d, overall: overallScore(d.results, d.assigned), duplicateName: false, flags });
  });
  const counts = new Map<string, number>();
  const key = (e: Entry) => e.sub.name.trim().toLowerCase();
  entries.forEach((e) => counts.set(key(e), (counts.get(key(e)) ?? 0) + 1));
  entries.forEach((e) => (e.duplicateName = (counts.get(key(e)) ?? 0) > 1));
  entries.forEach((e) => {
    if (e.duplicateName) e.flags.push('More than one code with this name');
    // Work brought in from a code (no name is kept on the computer, so it's matched to the codes pasted here).
    const from = e.sub.broughtIn ? nameByMark.get(e.sub.broughtIn) : undefined;
    if (from !== undefined && from.trim().toLowerCase() !== key(e)) e.flags.push(`Brought in from ${from || 'another student'}'s code`);
  });
  // The same Make a sound explanation, word for word, under two names.
  const whys = new Map<string, Entry[]>();
  entries.forEach((e) => {
    const w = e.sub.capstone?.why.trim().toLowerCase().replace(/\s+/g, ' ') ?? '';
    if (w.split(' ').length >= 8) whys.set(w, [...(whys.get(w) ?? []), e]);
  });
  whys.forEach((group) =>
    group.forEach((e) => {
      const others = [...new Set(group.filter((o) => key(o) !== key(e)).map((o) => o.sub.name || '(no name)'))];
      if (others.length) e.flags.push(`Same Make a sound explanation, word for word, as ${others.join(', ')}`);
    }),
  );
  entries.sort((a, b) => a.sub.name.localeCompare(b.sub.name));
  return { entries, unreadable };
}

function downloadCsv(entries: Entry[]) {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Student', 'Submitted', 'Time spent', 'Sections assigned', ...AUTO.map((s) => s.title), 'Auto-graded total', 'Make a sound: done', 'Sound name', 'Brief', 'Explanation', 'Flags'];
  const rows = entries.map((e) => {
    const c = e.sub.capstone;
    return [
      e.sub.name,
      e.sub.submittedAt ? new Date(e.sub.submittedAt).toISOString().slice(0, 16).replace('T', ' ') : '',
      fmtMinutes(e.sub.startedAt, e.sub.submittedAt),
      e.sub.assigned.length === STATIONS.length ? 'all' : e.sub.assigned.map((id) => STATIONS.find((s) => s.id === id)!.short).join(' + '),
      ...AUTO.map((s) => (e.sub.assigned.includes(s.id) ? stationScore(e.sub.results[s.id]) ?? 0 : 'not assigned')),
      e.overall ?? '',
      e.sub.assigned.includes('make') ? (capstoneComplete(c) ? 'yes' : 'no') : 'not assigned',
      c?.name ?? '',
      c && c.brief >= 0 ? CAPSTONE_BRIEFS[c.brief] : '',
      c?.why ?? '',
      e.flags.join('; '),
    ]
      .map(esc)
      .join(',');
  });
  const blob = new Blob([[header.map(esc).join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `wavelab-grades-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const cell = (n: number | null) => (n === null ? <span className="muted">–</span> : <span className={n >= 90 ? 'good' : n >= 70 ? 'part' : 'miss'}>{n}</span>);

/** Pick sections and get a link for Google Classroom. */
function AssignmentBuilder() {
  const [chosen, setChosen] = useState<StationId[]>(STATIONS.map((s) => s.id));
  const [copied, setCopied] = useState(false);
  const base = `${window.location.origin}${window.location.pathname}`;
  const link = chosen.length === STATIONS.length || chosen.length === 0 ? base : `${base}?s=${chosen.join(',')}`;
  const toggle = (id: StationId) => {
    setCopied(false);
    setChosen(chosen.includes(id) ? chosen.filter((x) => x !== id) : STATIONS.filter((s) => s.id === id || chosen.includes(s.id)).map((s) => s.id));
  };
  return (
    <section className="panel">
      <h3>Make an assignment link</h3>
      <p className="panel-note">Pick the sections to assign. Students who open the link only see those stations, and their codes are graded on just those.</p>
      <div className="checks">
        {STATIONS.map((s, i) => (
          <label key={s.id} className="check">
            <input type="checkbox" checked={chosen.includes(s.id)} onChange={() => toggle(s.id)} />
            <span>
              {i + 1}. {s.title} <span className="muted small">({s.section})</span>
            </span>
          </label>
        ))}
      </div>
      <input className="link-box" readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Assignment link" />
      <div className="btn-row">
        <button
          className="btn primary"
          disabled={!chosen.length}
          onClick={async () => {
            setCopied(await copyText(link));
          }}
        >
          Copy link
        </button>
        {copied && <span className="ok-line">Copied. Paste it into the Classroom assignment.</span>}
      </div>
    </section>
  );
}

/**
 * Teacher tools > Bring in a student's code: puts a student's last code back on this computer (a new Chromebook or a
 * cleared browser). Teacher only, never on the student page (his call: a student box invites copying). Adds to what is
 * already here: each station keeps whichever score is better. No name is kept: the next code records which code it
 * came from, and the grader flags it if that code belongs to someone else.
 */
function BringIn() {
  const [text, setText] = useState('');
  const [sub, setSub] = useState<Submission | null>(null);
  const [state, setState] = useState<'idle' | 'bad' | 'ask' | 'done' | 'failed'>('idle');
  const check = async () => {
    const s = await decodeSubmission(text);
    setSub(s);
    setState(s ? 'ask' : 'bad');
  };
  const link = (s: Submission) => `${window.location.origin}${window.location.pathname}${s.assigned.length === STATIONS.length ? '' : `?s=${s.assigned.join(',')}`}`;
  const bringIn = () => {
    if (!sub) return;
    const slotKey = sub.assigned.join(',');
    const here = readSlot(slotKey);
    const results: Results = { ...((here.results as Results) ?? {}) };
    // Answers travel with the score: only stations whose score comes from this code take this code's answers.
    // A code without answers leaves an empty list, so this computer's own answers never show under its score.
    const broughtReview: Review = { ...((here.broughtReview as Review) ?? {}) };
    for (const [id, r] of Object.entries(sub.results) as [StationId, Results[StationId]][]) {
      if ((stationScore(r) ?? -1) > (stationScore(results[id]) ?? -1)) {
        results[id] = r;
        broughtReview[id] = sub.review?.[id] ?? [];
      }
    }
    const values: Record<string, unknown> = { results, broughtIn: codeMark(text), broughtReview };
    const hereCap = here.capstone as Submission['capstone'];
    if (sub.capstone && !capstoneComplete(hereCap)) values.capstone = sub.capstone;
    if (!here.startedAt || (sub.startedAt && sub.startedAt < (here.startedAt as number))) values.startedAt = sub.startedAt;
    setState(writeSlot(slotKey, values) ? 'done' : 'failed');
  };
  return (
    <section className="panel">
      <h3>Bring in a student’s code</h3>
      <p className="panel-note">For a student on a different computer, or whose browser was cleared: paste their last code and their work is added to this computer. Stations already done here keep the better score.</p>
      <textarea
        className="code"
        rows={3}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setState('idle');
        }}
        placeholder="Paste one student's code"
        aria-label="A student's code to bring in"
      />
      <div className="btn-row">
        <button className="btn secondary" disabled={!text.trim()} onClick={check}>
          Bring In
        </button>
      </div>
      {state === 'bad' && <p className="warn">That code couldn’t be read. Ask the student to copy it again.</p>}
      {state === 'ask' && sub && (
        <div className="confirm-inline">
          <p>
            Are you sure? This adds <strong>{sub.name || 'this student'}</strong>’s work ({Object.keys(sub.results).length} station{Object.keys(sub.results).length === 1 ? '' : 's'}
            {sub.capstone ? ' and their sound' : ''}) to this computer.
          </p>
          <div className="btn-row">
            <button className="btn primary" onClick={bringIn}>
              Yes, bring it in
            </button>
            <button className="btn quiet" onClick={() => setState('idle')}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {state === 'done' && sub && (
        <p className="ok-line">
          Done. <a href={link(sub)}>Open their stations</a> on this computer. If someone else types their name on the next code, it will be flagged.
        </p>
      )}
      {state === 'failed' && <p className="warn">This browser won’t save (a private window?), so the work couldn’t be brought in.</p>}
    </section>
  );
}

function CapstonePlayer({ sub }: { sub: Submission }) {
  const c = sub.capstone!;
  const [on, setOn] = useState(false);
  const [lit, setLit] = useState<number[]>([]);
  const ref = useRef(c);
  ref.current = c;
  useEffect(() => {
    if (!on) return;
    return startRiff(() => ref.current, setLit);
  }, [on]);
  useEffect(() => () => setOn(false), [sub]);
  const [lo, hi] = riffRange(c);
  return (
    <div className="capstone-review">
      <h4>Make a sound: “{c.name || 'untitled'}”</h4>
      <p>
        <strong>Brief:</strong> {c.brief >= 0 ? CAPSTONE_BRIEFS[c.brief] : 'none picked'}
      </p>
      <p>
        <strong>Explanation:</strong> {c.why || <span className="muted">none</span>}
      </p>
      <p className="muted small">
        {CAPSTONE_PITCHES[c.pitch]?.label} pitch, {c.punchy ? 'fast/punchy' : 'slow/soft'} attack
      </p>
      <HarmonicBars amps={capstoneAmps(c)} count={8} label="The student's harmonic recipe" />
      <div className="btn-row">
        <LoopButton on={on} onToggle={() => setOn(!on)} playLabel="Play their loop" stopLabel="Stop" />
        <PlayButton onClick={() => playCapstoneNote(c)}>Play one note</PlayButton>
      </div>
      <Piano lo={lo} hi={hi} lit={lit} label="Notes playing" showNames={false} />
    </div>
  );
}

export function TeacherGrader({ onBack }: { onBack: () => void }) {
  const [text, setText] = useState('');
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const [open, setOpen] = useState<number | null>(null);

  const read = async () => {
    const res = await parse(text);
    setEntries(res.entries);
    setUnreadable(res.unreadable);
    setOpen(res.entries.length === 1 ? 0 : null);
  };

  const avg = (fn: (e: Entry) => number | null) => {
    const vals = (entries ?? []).map(fn).filter((v): v is number => v !== null);
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  };
  const scoreFor = (e: Entry, id: StationId) => (e.sub.assigned.includes(id) ? stationScore(e.sub.results[id]) ?? 0 : null);
  const sel = entries?.find((e) => e.id === open);
  const selIndex = entries && sel ? entries.indexOf(sel) : -1;
  const detailRef = useRef<HTMLElement>(null);
  // Bring a student's work into view when they're picked (the table can be long).
  useEffect(() => {
    if (open !== null) detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [open]);

  return (
    <div className="teacher">
      <header className="station-head">
        <h2>Teacher tools</h2>
        <p className="goal">Make assignment links and grade student codes. Nothing is saved or sent anywhere.</p>
      </header>

      <AssignmentBuilder />

      <section className="panel">
        <h3>Grade codes</h3>
        <p className="panel-note">Paste one code or a whole class of them (a column copied from Classroom or a spreadsheet works).</p>
        <textarea className="code" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste codes here, one per line. Names on the same line are fine." aria-label="Student codes" />
        <div className="btn-row">
          <button className="btn primary" disabled={!text.trim()} onClick={read}>
            Read codes
          </button>
          {entries && entries.length > 0 && (
            <button className="btn secondary" onClick={() => downloadCsv(entries)}>
              Download CSV
            </button>
          )}
          <button className="btn quiet" onClick={onBack}>
            Back to the stations
          </button>
        </div>
        {unreadable.length > 0 && (
          <p className="warn">
            Couldn’t read {unreadable.length} code{unreadable.length > 1 ? 's' : ''} (incomplete, mistyped or edited): {unreadable.join(', ')}. Ask those students to copy their code again.
          </p>
        )}
      </section>

      {entries && entries.length > 0 && (
        <section className="panel wide">
          <h3>
            {entries.length} student{entries.length > 1 ? 's' : ''}
          </h3>
          <div className="table-scroll">
            <table className="grades">
              <thead>
                <tr>
                  <th>Student</th>
                  {AUTO.map((s) => (
                    <th key={s.id}>{s.short}</th>
                  ))}
                  <th>Total</th>
                  <th>Make</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id} className={open === e.id ? 'open' : ''} onClick={() => setOpen(open === e.id ? null : e.id)}>
                    <th scope="row">
                      <button className="link">{e.sub.name || '(no name)'}</button>
                      {e.flags.length > 0 && (
                        <span className="flag" title={e.flags.join('\n')}>
                          {' '}⚑{e.flags.length > 1 ? e.flags.length : ''}
                        </span>
                      )}
                    </th>
                    {AUTO.map((s) => (
                      <td key={s.id}>{cell(scoreFor(e, s.id))}</td>
                    ))}
                    <td className="strong">{e.overall ?? '–'}</td>
                    <td>{!e.sub.assigned.includes('make') ? <span className="muted">–</span> : capstoneComplete(e.sub.capstone) ? '✓' : <span className="miss">not done</span>}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Class average</th>
                  {AUTO.map((s) => (
                    <td key={s.id}>{cell(avg((e) => scoreFor(e, s.id)))}</td>
                  ))}
                  <td className="strong">{avg((e) => e.overall) ?? '–'}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          {entries.some((e) => e.flags.length) && <p className="muted small">⚑ = worth a look (the same code pasted twice, an edited code, work brought in from someone else’s code…). Click the student to see why.</p>}
          <p className="muted small">“–” means that section wasn’t assigned. Click a student to see every question, what they answered, and to hear their work.</p>
        </section>
      )}

      {sel && (
        <section className="panel" ref={detailRef}>
          <div className="rv-top">
            <h3>{sel.sub.name}</h3>
            {entries && entries.length > 1 && (
              <div className="rv-nav">
                <button className="btn quiet small" disabled={selIndex <= 0} onClick={() => setOpen(entries[selIndex - 1].id)}>
                  ← Previous
                </button>
                <span className="muted small">
                  {selIndex + 1} of {entries.length}
                </span>
                <button className="btn quiet small" disabled={selIndex >= entries.length - 1} onClick={() => setOpen(entries[selIndex + 1].id)}>
                  Next →
                </button>
              </div>
            )}
          </div>
          <p className="muted">
            Turned in {fmtDate(sel.sub.submittedAt)}
            {fmtMinutes(sel.sub.startedAt, sel.sub.submittedAt) && `, ${fmtMinutes(sel.sub.startedAt, sel.sub.submittedAt)} after starting`}
          </p>
          {sel.flags.length > 0 && (
            <ul className="warn flag-list">
              {sel.flags.map((f) => (
                <li key={f}>⚑ {f}</li>
              ))}
            </ul>
          )}
          <StudentReview key={sel.id} sub={sel.sub} />
          {sel.sub.assigned.includes('make') && (sel.sub.capstone ? <CapstonePlayer key={sel.id} sub={sel.sub} /> : <p className="muted">No sound made yet.</p>)}
        </section>
      )}

      {entries && entries.length > 0 && <ClassQuestions subs={entries.map((e) => e.sub)} />}

      <BringIn />
    </div>
  );
}
