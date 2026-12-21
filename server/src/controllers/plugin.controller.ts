import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  LegacyPluginTemplateResponseDto,
  PluginMethodResponseDto,
  PluginMethodSearchDto,
  PluginResponseDto,
  PluginSearchDto,
} from 'src/dtos/plugin.dto.js';
import { Permission } from 'src/enum.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { PluginService } from 'src/services/plugin.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags('Plugins')
@Controller('plugins')
export class PluginController {
  constructor(private readonly pluginService: PluginService) {}

  // ---------------------------------------------------------------------------
  // Plugin Discovery & Catalog
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.PluginRead })
  @Endpoint({
    summary: 'List all plugins',
    description: 'Retrieve a list of plugins available to the authenticated user.',
    history: HistoryBuilder.v3(),
  })
  searchPlugins(@Query() query: PluginSearchDto): Promise<PluginResponseDto[]> {
    return this.pluginService.search(query);
  }

  @Get('methods')
  @Authenticated({ permission: Permission.PluginRead })
  @Endpoint({
    summary: 'Retrieve plugin methods',
    description: 'Retrieve a list of plugin methods',
    history: HistoryBuilder.v3(),
  })
  searchPluginMethods(@Query() query: PluginMethodSearchDto): Promise<PluginMethodResponseDto[]> {
    return this.pluginService.searchMethods(query);
  }

  @Get('templates')
  @Authenticated({ permission: Permission.PluginRead })
  @Endpoint({
    summary: 'Retrieve workflow templates',
    description: 'Retrieve workflow templates provided by installed plugins',
    history: HistoryBuilder.v3(),
  })
  searchPluginTemplates(): Promise<LegacyPluginTemplateResponseDto[]> {
    return this.pluginService.searchTemplates();
  }

  // ---------------------------------------------------------------------------
  // Single Plugin Lookup
  // ---------------------------------------------------------------------------

  @Get(':id')
  @Authenticated({ permission: Permission.PluginRead })
  @Endpoint({
    summary: 'Retrieve a plugin',
    description: 'Retrieve information about a specific plugin by its ID.',
    history: HistoryBuilder.v3(),
  })
  getPlugin(@Param() params: UUIDParamDto): Promise<PluginResponseDto> {
    return this.pluginService.get(params.id);
  }
}
