import { createZodDto } from 'nestjs-zod';
import z from 'zod';

export const JsonSchemaTypeSchema = z
  .enum(['string', 'number', 'integer', 'boolean', 'object'])
  .meta({ id: 'JsonSchemaType' });

export const JsonSchemaPropertySchema = z
  .object({
    type: JsonSchemaTypeSchema.optional().default('object').describe('Type'),
    title: z.string().describe('Title'),
    description: z.string().describe('Description'),
    default: z.any().optional().describe('Default value'),
    enum: z.array(z.string()).optional().describe('Valid choices for enum types'),
    // FL-1971: what a person sees for each choice, so a stored value such as `append` reads "Add it after"
    enumTitles: z.array(z.string()).optional().describe('The words shown for each choice, in the order of enum'),
    minimum: z.number().optional().describe('Minimum value for number types'),
    maximum: z.number().optional().describe('Maximum value for number types'),
    precision: z.number().default(1).optional().describe('Smallest interval (granularity) for number types'),
    array: z.boolean().optional().describe('Type is an array type'),
    // FL-1973: a list that holds one choice, such as the one preset an automation applies
    maxItems: z.int().min(1).optional().describe('Most items an array type holds'),
    required: z.array(z.string()).optional().describe('A list of required properties'),
    uiHint: z
      .object({
        type: z.string().optional(),
        order: z.int().optional(),
      })
      .optional(),
    get properties(): z.ZodOptional<z.ZodRecord<z.ZodString, typeof JsonSchemaPropertySchema>> {
      return z.record(z.string(), JsonSchemaPropertySchema).optional();
    },
  })
  .meta({ id: 'JsonSchemaPropertyDto' });

export const JsonSchemaSchema = z
  .object({
    ...JsonSchemaPropertySchema.shape,
    title: z.string().optional().describe('Title'),
    description: z.string().optional().describe('Description'),
  })
  .meta({ id: 'JsonSchemaDto' });

export class JsonSchemaDto extends createZodDto(JsonSchemaSchema) {}
