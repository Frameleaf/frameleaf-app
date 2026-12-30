export function parseBulkClients(text: string) {
  return text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, index) => {
      const fields = /^\s*(?:"((?:[^"]|"")*)"|([^",]+))\s*,\s*"?([^"\s,]+)"?\s*$/.exec(line);
      const clientName = (fields?.[1]?.replaceAll('""', '"') ?? fields?.[2] ?? '').trim();
      const clientEmail = fields?.[3] ?? '';
      return {
        index,
        clientName,
        clientEmail,
        valid:
          clientName.length > 0 &&
          clientName.length <= 200 &&
          clientEmail.length <= 254 &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail),
      };
    });
}

/** The library's folders as somebody knows them: without the part of the server's path they all share. */
export function folderChoices(paths: string[]) {
  const split = paths.map((path) => path.split('/').filter(Boolean));
  let shared = 0;
  while (split.length > 0 && split.every((parts) => parts.length > shared + 1 && parts[shared] === split[0][shared])) {
    shared++;
  }
  return paths.map((path, index) => ({ path, label: split[index].slice(shared).join(' / ') || path }));
}
