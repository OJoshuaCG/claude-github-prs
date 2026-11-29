// Human-facing text: the PR template and the few messages a person (not the model) reads.
// Identifiers never go through here; they are always English.

export const MARKER = '<!-- prs:managed -->';

const TEMPLATE = {
  en: {
    tasks: 'Tasks',
    changes: 'Changes',
    test: 'How to test',
    risks: 'Risks',
    closes: 'Closes',
    refs: 'Refs',
    noTasks: '_No linked tasks._',
  },
  es: {
    tasks: 'Tareas',
    changes: 'Cambios',
    test: 'Cómo probar',
    risks: 'Riesgos',
    closes: 'Cierra',
    refs: 'Avanza',
    noTasks: '_Sin tareas vinculadas._',
  },
};

const MESSAGES = {
  en: {
    stopReminder: (n, tasks) =>
      `github-prs: ${n} commit(s) linked to ${tasks} are not in a PR yet. Run /pr when you are ready.`,
    stopReminderCommit: (n, tasks) =>
      `github-prs: ${n} unpushed commit(s) linked to ${tasks}. Run /pr to push and record them.`,
  },
  es: {
    stopReminder: (n, tasks) =>
      `github-prs: ${n} commit(s) vinculados a ${tasks} todavía no están en un PR. Ejecuta /pr cuando estés listo.`,
    stopReminderCommit: (n, tasks) =>
      `github-prs: ${n} commit(s) sin subir vinculados a ${tasks}. Ejecuta /pr para subirlos y registrarlos.`,
  },
};

function base(lang) {
  return String(lang ?? 'en').toLowerCase().split('-')[0];
}

/** Template words for `lang`. Unknown languages get English words and `translate: true`. */
export function templateWords(lang) {
  const b = base(lang);
  return TEMPLATE[b] ? { ...TEMPLATE[b], translate: false } : { ...TEMPLATE.en, translate: true };
}

export function message(lang, key, ...args) {
  const table = MESSAGES[base(lang)] ?? MESSAGES.en;
  return table[key](...args);
}

/** Link for a task reference. Only ClickUp is known; other providers show the bare ref. */
export function taskLink(ref) {
  const m = String(ref).match(/^CU-(.+)$/);
  return m ? `https://app.clickup.com/t/${m[1]}` : null;
}

/**
 * The PR body skeleton. The task list is filled in from the trailers; the other sections carry
 * HTML-comment hints the model replaces with real content before publishing.
 */
export function bodySkeleton(tasks, lang) {
  const w = templateWords(lang);
  const lines = [`## ${w.tasks}`];
  if (tasks.length === 0) lines.push(w.noTasks);
  for (const t of tasks) {
    const icon = t.action === 'closes' ? '✅' : '🔄';
    const verb = t.action === 'closes' ? w.closes : w.refs;
    const link = taskLink(t.ref);
    const label = link ? `[${t.ref}](${link})` : t.ref;
    lines.push(`- ${icon} ${verb} ${label}${t.title ? `: ${t.title}` : ''}`);
  }
  lines.push(
    '',
    `## ${w.changes}`,
    '<!-- One bullet per meaningful change: file or area, and what changed. Technical. -->',
    '',
    `## ${w.test}`,
    '<!-- Steps a reviewer can follow to verify the change. -->',
    '',
    `## ${w.risks}`,
    '<!-- What could break, and how it is mitigated. Write "None known" if there are none. -->',
    '',
    MARKER,
  );
  return lines.join('\n');
}

/** True when the body still contains the template's placeholder comments. */
export function hasPlaceholders(body) {
  return /<!-- (One bullet per meaningful change|Steps a reviewer can follow|What could break)/.test(body);
}

/** Ensure the managed marker is present exactly once at the end. */
export function withMarker(body) {
  const clean = String(body ?? '').replaceAll(MARKER, '').trimEnd();
  return `${clean}\n\n${MARKER}\n`;
}
