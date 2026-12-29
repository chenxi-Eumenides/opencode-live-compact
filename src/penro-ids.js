// Derived from Penro Loop v1.2.0 by Xiangjin Xie. Apache-2.0, see NOTICE and LICENSE-PENRO.
// 归档标识（session/cut/fold/ingress）的合法性校验与目标解析，供 recall 鉴权与分页共用。
// Session, cut and fold IDs are always single identifiers.
export const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_@.-]{1,240}$/.test(id) && !id.includes("..");

// Responses adapters pair a call ID with its item ID. Keep both parts
// in the ingress key; only the digest of that key is used as a file name.
export function validArchiveId(kind, id) {
  if (kind !== "ingress") return validId(id);
  if (typeof id !== "string" || id.length > 240) return false;
  const parts = id.split("|");
  return parts.length <= 2 && parts.every(validId);
}

// Resolve the same result and line selectors for authorization and paging.
export function archiveTarget(target) {
  if (typeof target !== "string" || target.length > 300) return;
  const [, key, seq, first, last] = /^([^#]+)(?:#S([0-9]+))?(?:#L([0-9]+)(?:-L([0-9]+))?)?$/.exec(target) || [];
  const resultSeq = seq === undefined ? undefined : Number(seq);
  if (seq !== undefined && (key.includes(":") || !Number.isSafeInteger(resultSeq))) return;
  if (key) return { key, resultSeq, first, last };
}
