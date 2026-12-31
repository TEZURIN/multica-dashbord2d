/**
 * One phrase into the tasks it names. Text rules only, no model: a line break
 * or a semicolon is a separator someone chose, while a comma or an "and" may
 * just as well belong to one task. `certain` says which of the two happened, so
 * the caller can show the split before it creates anything.
 */
export interface PhraseSplit {
  titles: string[];
  certain: boolean;
  /** The phrase named more tasks than one phrase may create; the rest is not in `titles`. */
  truncated: boolean;
}

export const MAX_PHRASE_TASKS = 6;

const HARD = /[;；\n]+/;
// Verbs a second task starts with. "Fix login and logout" is one task;
// "fix login and add logout" may be two.
const VERBS =
  "add|build|change|check|clean|connect|create|delete|fix|improve|investigate|make|move|remove|rename|replace|rewrite|set up|speed up|test|update|write|" +
  "добавь|добавить|измени|исправь|исправить|напиши|настрой|обнови|перепиши|переделай|подключи|поменяй|почини|починить|проверь|проверить|сделай|сделать|создай|создать|собери|убери|убрать|удали|удалить|улучши|ускорь";
const SOFT = new RegExp(`[,，、]+|\\s+(?:and|then|и|затем)\\s+(?=(?:${VERBS})(?:\\s|$))`, "iu");
const LEADING = /^(?:and|then|и|потом|затем|ещё|[-*•]|\d+[.)])\s+/iu;

function clean(part: string): string {
  let title = part.trim();
  while (LEADING.test(title)) title = title.replace(LEADING, "");
  title = title.replace(/[.!。]+$/u, "").trim();
  return title ? title[0]!.toUpperCase() + title.slice(1) : "";
}

const pieces = (text: string, by: RegExp) => text.split(by).map(clean).filter(Boolean);

export function splitPhrase(text: string): PhraseSplit {
  const lines = pieces(text, HARD);
  const titles = lines.flatMap((line) => pieces(line, SOFT));
  return {
    titles: titles.slice(0, MAX_PHRASE_TASKS),
    certain: titles.length === lines.length && titles.length <= MAX_PHRASE_TASKS,
    truncated: titles.length > MAX_PHRASE_TASKS,
  };
}
