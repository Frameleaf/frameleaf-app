import { createZodDto } from 'nestjs-zod';
import z from 'zod';

export const StudioSendBackTargetSchema = z
  .enum(['premiere', 'resolve', 'finalcut', 'aaf', 'edl'])
  .describe(
    'Where the project goes: `premiere` gets Final Cut Pro 7 XML (.xml), `resolve` OpenTimelineIO (.otio), `finalcut` Final Cut Pro XML (.fcpxml), `aaf` an AAF file (.aaf) for Media Composer and Pro Tools, `edl` an edit decision list (.edl) any editor imports',
  )
  .meta({ id: 'StudioSendBackTarget' });

export const StudioSendBackNoteCodeSchema = z
  .enum(['effects', 'titles', 'upper-tracks', 'picture-moves', 'nests', 'grades'])
  .describe('What that kind of file cannot carry from a Studio project')
  .meta({ id: 'StudioSendBackNoteCode' });

export class StudioSendBackDto extends createZodDto(
  z
    .object({
      name: z.string().describe('The project name, which names the file'),
      targets: z.array(
        z.object({
          target: StudioSendBackTargetSchema,
          fileName: z.string().describe('The name of the file this target downloads'),
          staysBehind: z
            .array(
              z.object({
                code: StudioSendBackNoteCodeSchema,
                clips: z.array(z.string()).describe('The clips it applies to, by name'),
              }),
            )
            .describe('What this file cannot carry, naming the clips'),
        }),
      ),
      media: z
        .object({
          files: z.int().min(0).describe('Files of yours the project uses'),
          sizeBytes: z.int().min(0).describe('Their size together'),
          unnamed: z
            .int()
            .min(0)
            .describe(
              'Files the project uses that are not yours to send or are no longer in your library; their clips are written as missing media',
            ),
        })
        .describe('The media an archive with the media would hold'),
    })
    .meta({ id: 'StudioSendBackDto' }),
) {}

export class StudioSendBackFileDto extends createZodDto(
  z.object({ target: StudioSendBackTargetSchema }).meta({ id: 'StudioSendBackFileDto' }),
) {}
