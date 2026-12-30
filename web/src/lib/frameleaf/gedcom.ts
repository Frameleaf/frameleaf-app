import { getBaseUrl } from '@frameleaf/sdk';

export type GedcomImportIndividual = {
  gedcomId: string;
  name: string;
  birthDate?: string | null;
  birthDatePrecision?: string | null;
  deathDate?: string | null;
  deathDatePrecision?: string | null;
  suggestedPersonId: string | null;
  suggestedPersonName: string | null;
  suggestedPersonUpdatedAt: string | null;
  suggestedPersonHasThumbnail: boolean;
  matchConfidence: string;
  existingTreePersonId: string | null;
};

export type GedcomImportPreview = {
  importId: string;
  fileName: string;
  peopleCount: number;
  relationshipCount: number;
  individuals: GedcomImportIndividual[];
};

export type GedcomImportDecision = {
  gedcomId: string;
  action: 'match' | 'create' | 'skip';
  personId?: string;
};

export type GedcomImportApplyResult = {
  matchedCount: number;
  createdTreePeopleCount: number;
  reusedTreePeopleCount: number;
  relationshipsAddedCount: number;
  skippedCount: number;
};

export class GedcomUploadError extends Error {
  constructor(
    message: string,
    public readonly line?: number,
  ) {
    super(message);
    this.name = 'GedcomUploadError';
  }
}

export const gedcomExportUrl = () => `${getBaseUrl()}/people/gedcom`;

export const downloadFamilyTreeGedcom = async (): Promise<void> => {
  const response = await fetch(gedcomExportUrl(), {
    method: 'GET',
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Export failed (${response.status})`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'family-tree.ged';
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
};

export const previewGedcomImport = async (file: File): Promise<GedcomImportPreview> => {
  const form = new FormData();
  form.append('file', file, file.name);
  const response = await fetch(`${getBaseUrl()}/people/gedcom`, {
    method: 'POST',
    credentials: 'include',
    body: form,
  });
  if (!response.ok) {
    let message = '';
    let line: number | undefined;
    try {
      const payload = (await response.json()) as { message?: string | string[]; line?: number };
      if (typeof payload.message === 'string') {
        message = payload.message;
      } else if (Array.isArray(payload.message)) {
        message = payload.message.join(', ');
      }
      if (typeof payload.line === 'number') {
        line = payload.line;
      }
    } catch {
      // non-JSON error body
    }
    throw new GedcomUploadError(message || `Upload failed (${response.status})`, line);
  }
  return (await response.json()) as GedcomImportPreview;
};

export const applyGedcomImport = async (
  importId: string,
  decisions: GedcomImportDecision[],
): Promise<GedcomImportApplyResult> => {
  const response = await fetch(`${getBaseUrl()}/people/gedcom/${encodeURIComponent(importId)}/apply`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decisions }),
  });
  if (!response.ok) {
    let message = '';
    try {
      const payload = (await response.json()) as { message?: string | string[] };
      if (typeof payload.message === 'string') {
        message = payload.message;
      } else if (Array.isArray(payload.message)) {
        message = payload.message.join(', ');
      }
    } catch {
      // ignore
    }
    throw new Error(message || `Import failed (${response.status})`);
  }
  return (await response.json()) as GedcomImportApplyResult;
};
