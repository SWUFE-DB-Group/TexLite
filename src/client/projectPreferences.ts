import { scopedStorageKey } from "./basePath";
import { readStorage, writeStorage } from "./browserStorage";
import { PROJECT_ORDER_LIMIT, projectOrderIds } from "../shared/projectCatalog";

function key(userId: string) {
  return scopedStorageKey(`texlite-projects:${encodeURIComponent(userId)}:favorites`);
}

export function readProjectOrder(userId: string): string[] {
  try {
    const ids: unknown = JSON.parse(readStorage(key(userId)) ?? "[]");
    return projectOrderIds(ids);
  } catch { return []; }
}

export function saveProjectOrder(userId: string, ids: string[]) {
  return writeStorage(key(userId), JSON.stringify(ids.slice(0, PROJECT_ORDER_LIMIT)));
}
