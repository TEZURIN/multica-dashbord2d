import type { WorkClash } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import type { TreeStage } from "./tree-stage";

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The label on the dotted line between two cards that change the same place. */
export function ClashLabel({
  id,
  clash,
  names,
  stage,
  hidden,
  onOpen,
}: {
  id: string;
  clash: Pick<WorkClash, "kind" | "files" | "file_count">;
  names: readonly [string, string];
  stage: TreeStage;
  hidden: boolean;
  onOpen: (id: string) => void;
}) {
  const { t } = useT("work");
  const file = fileName(clash.files[0]?.path ?? "");
  const text = clash.kind === "lines" ? t(($) => $.clash.lines, { file }) : t(($) => $.clash.file, { file });
  const label = clash.file_count > 1 ? `${text} +${clash.file_count - 1}` : text;
  return (
    <Button
      ref={stage.ref("clash-label", id)}
      size="xs"
      variant="outline"
      data-work-control=""
      data-work-clash={clash.kind}
      inert={hidden}
      aria-label={`${names.join(", ")}: ${label}`}
      onClick={() => onOpen(id)}
      className={cn("absolute top-0 left-0 z-2 max-w-64 bg-card dark:bg-card", clash.kind === "lines" && "border-destructive dark:border-destructive")}
    >
      <span className="truncate">{label}</span>
    </Button>
  );
}

/** What two cards both change, and what a person can do about it. */
export function ClashDialog({
  clash,
  first,
  second,
  onMergeFirst,
  onCombine,
  onClose,
}: {
  clash: Pick<WorkClash, "kind" | "files" | "file_count">;
  /** The one that is better merged first. */
  first: string;
  second: string;
  onMergeFirst: () => void;
  /** Undefined when the two cannot become one shared pull request. */
  onCombine?: () => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const lines = clash.kind === "lines";
  const more = clash.file_count - clash.files.length;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {lines ? t(($) => $.clash.title_lines, { first, second }) : t(($) => $.clash.title_file, { first, second })}
          </DialogTitle>
          <DialogDescription>
            {lines ? t(($) => $.clash.about_lines, { second }) : t(($) => $.clash.about_file, { second })}
          </DialogDescription>
        </DialogHeader>
        <ul className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
          {clash.files.map((file) => (
            <li key={file.path} className="wrap-anywhere">
              {file.path}
              <span className="block text-label text-muted-foreground">
                {file.kind === "lines" ? t(($) => $.clash.at_line, { line: file.line }) : t(($) => $.clash.lines_unknown)}
              </span>
            </li>
          ))}
          {more > 0 && <li className="text-muted-foreground">{t(($) => $.clash.more, { count: more })}</li>}
        </ul>
        <DialogFooter>
          {onCombine && (
            <Button variant="outline" onClick={onCombine}>
              {t(($) => $.shared.combine)}
            </Button>
          )}
          <Button onClick={onMergeFirst}>{t(($) => $.clash.merge_first, { first })}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
