import { BadRequestException, Injectable } from '@nestjs/common';
import type {
  LegacyPluginTemplateResponseDto,
  PluginMethodResponseDto,
  PluginMethodSearchDto,
  PluginResponseDto,
  PluginSearchDto,
} from 'src/dtos/plugin.dto.js';
import { mapMethod, mapPlugin, mapTemplate } from 'src/dtos/plugin.dto.js';
import { LegacyWorkflowTriggerSchema } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isMethodCompatible } from 'src/utils/workflow.js';

const isLegacyTemplateCompatible = (
  candidate: ReturnType<typeof mapTemplate>,
): candidate is LegacyPluginTemplateResponseDto => {
  // FL-1979: legacy clients without block support would execute only raw actions, skipping decision blocks.
  const hasBlockTree = Boolean(candidate.tree?.length);
  return !hasBlockTree && LegacyWorkflowTriggerSchema.safeParse(candidate.trigger).success;
};

@Injectable()
export class PluginService extends BaseService {
  async search(query: PluginSearchDto): Promise<PluginResponseDto[]> {
    const records = await this.pluginRepository.search(query);
    return records.map((record) => mapPlugin(record));
  }

  async get(pluginId: string): Promise<PluginResponseDto> {
    const record = await this.pluginRepository.get(pluginId);
    if (!record) {
      throw new BadRequestException('Plugin not found');
    }

    return mapPlugin(record);
  }

  async searchMethods(query: PluginMethodSearchDto): Promise<PluginMethodResponseDto[]> {
    const records = await this.pluginRepository.searchMethods(query);
    const compatible = query.trigger ? records.filter((entry) => isMethodCompatible(entry, query.trigger!)) : records;

    return compatible.map((entry) => mapMethod(entry));
  }

  async searchTemplates(): Promise<LegacyPluginTemplateResponseDto[]> {
    // Only templates belonging to enabled plugins are surfaced, matching method visibility.
    const activePlugins = await this.pluginRepository.search({ enabled: true });
    const mappedTemplates = activePlugins.flatMap((record) =>
      record.templates.map((template) => mapTemplate(record, template)),
    );

    return mappedTemplates.filter(isLegacyTemplateCompatible);
  }
}
