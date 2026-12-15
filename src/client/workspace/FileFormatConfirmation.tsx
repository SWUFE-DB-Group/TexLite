import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { ConfirmDialog } from "../Dialog";

interface FormatRequest {
  projectId: string;
  path: string;
  run: (path: string) => void;
}

export function useFileFormatConfirmation(projectId: string, availablePath: string | null) {
  const [pending, setPending] = useState<FormatRequest | null>(null);
  const active = pending?.projectId === projectId && pending.path === availablePath ? pending : null;
  useEffect(() => {
    if (pending && !active) setPending(null);
  }, [pending, active]);

  return {
    request(run: FormatRequest["run"]) {
      if (availablePath) setPending({ projectId, path: availablePath, run });
    },
    dialog: {
      path: active?.path ?? null,
      onCancel: () => setPending(null),
      onConfirm: () => {
        setPending(null);
        if (active) active.run(active.path);
      }
    }
  };
}

export function FileFormatConfirmation({ path, onCancel, onConfirm }: {
  path: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return <ConfirmDialog
    open={path !== null}
    title={t("editor.formatFileConfirmTitle")}
    description={<Trans i18nKey="editor.formatFileConfirmDescription" values={{ path: path ?? "" }}
      components={{ file: <strong className="folder-destination-path" /> }} />}
    confirmLabel={t("editor.format")}
    onCancel={onCancel}
    onConfirm={onConfirm}
  />;
}
