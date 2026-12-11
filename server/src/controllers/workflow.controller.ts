import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  LegacyWorkflowTriggerResponseDto,
  WorkflowApprovalAnswerDto,
  WorkflowApprovalResponseDto,
  WorkflowBatchParamsDto,
  WorkflowBatchResponseDto,
  WorkflowCapabilitiesDto,
  WorkflowCreateDto,
  WorkflowDiscoveryResponseDto,
  WorkflowGetLogsDto,
  WorkflowLogEntryDto,
  WorkflowPreviewDto,
  WorkflowPreviewResponseDto,
  WorkflowResponseDto,
  WorkflowRunParamsDto,
  WorkflowSearchDto,
  WorkflowShareResponseDto,
  WorkflowSuggestionDismissDto,
  WorkflowSuggestionResponseDto,
  WorkflowTestRunResponseDto,
  WorkflowUpdateDto,
  WorkflowWaitingResponseDto,
} from 'src/dtos/workflow.dto.js';
import { Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags('Workflows')
@Controller('workflows')
export class WorkflowController {
  constructor(private service: WorkflowService) {}

  @Post()
  @Authenticated({ permission: Permission.WorkflowCreate })
  @Endpoint({
    summary: 'Create a workflow',
    description: 'Create a new workflow, the workflow can also be created with empty filters and actions.',
    history: HistoryBuilder.v3(),
  })
  createWorkflow(@Auth() auth: AuthDto, @Body() dto: WorkflowCreateDto): Promise<WorkflowResponseDto> {
    return this.service.create(auth, dto);
  }

  @Get()
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'List all workflows',
    description: 'Retrieve a list of workflows available to the authenticated user.',
    history: HistoryBuilder.v3(),
  })
  searchWorkflows(@Auth() auth: AuthDto, @Query() dto: WorkflowSearchDto): Promise<WorkflowResponseDto[]> {
    return this.service.search(auth, dto);
  }

  @Get('triggers')
  @Authenticated({ permission: false })
  @Endpoint({
    summary: 'List all workflow triggers',
    description: 'Retrieve a list of all available workflow triggers.',
    history: HistoryBuilder.v3(),
  })
  getWorkflowTriggers(): LegacyWorkflowTriggerResponseDto[] {
    return this.service.getTriggers();
  }

  @Get('automation/discovery')
  @Authenticated({ permission: Permission.PluginRead })
  @Endpoint({
    summary: 'Discover all workflow triggers and plugin templates',
    description:
      'Includes change-driven and scheduled automation. Legacy discovery endpoints retain their original trigger values.',
    history: HistoryBuilder.v3(),
  })
  getWorkflowDiscovery(@Auth() auth: AuthDto): Promise<WorkflowDiscoveryResponseDto> {
    return this.service.discovery(auth);
  }

  @Get('automation/capabilities')
  @Authenticated({ permission: false })
  getWorkflowCapabilities(): Promise<WorkflowCapabilitiesDto> {
    return this.service.capabilities();
  }

  @Post('preview')
  @Authenticated({ permission: Permission.WorkflowRead })
  previewWorkflow(@Auth() auth: AuthDto, @Body() dto: WorkflowPreviewDto): Promise<WorkflowPreviewResponseDto> {
    return this.service.preview(auth, dto);
  }

  @Post('test-run')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'Test run a workflow',
    description:
      'Count the photos that would reach each action and block, and take each path, without running anything or changing a photo.',
    history: HistoryBuilder.v3(),
  })
  testRunWorkflow(@Auth() auth: AuthDto, @Body() dto: WorkflowPreviewDto): Promise<WorkflowTestRunResponseDto> {
    return this.service.testRun(auth, dto);
  }

  @Get('suggestions')
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'Suggested templates',
    description:
      'Up to three templates with the most photos in your library they would help with, leaving out ones you set up or dismissed. Counted in the background: the first answer can be empty.',
    history: HistoryBuilder.v3(),
  })
  getWorkflowSuggestions(@Auth() auth: AuthDto): Promise<WorkflowSuggestionResponseDto[]> {
    return this.service.getSuggestions(auth);
  }

  @Post('suggestions/dismiss')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.WorkflowUpdate })
  @Endpoint({
    summary: 'Dismiss a suggestion',
    description: 'Stop suggesting this template.',
    history: HistoryBuilder.v3(),
  })
  dismissWorkflowSuggestion(@Auth() auth: AuthDto, @Body() dto: WorkflowSuggestionDismissDto): Promise<void> {
    return this.service.dismissSuggestion(auth, dto.templateKey);
  }

  @Get('approvals')
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'List approvals',
    description: 'The photos your automations stopped at an Ask me first block and nobody has answered for.',
    history: HistoryBuilder.v3(),
  })
  getWorkflowApprovals(@Auth() auth: AuthDto): Promise<WorkflowApprovalResponseDto[]> {
    return this.service.getApprovals(auth);
  }

  @Post('approvals/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.WorkflowUpdate })
  @Endpoint({
    summary: 'Answer an approval',
    description: 'Say yes or no to one photo an automation asked about. Its run carries on within a minute.',
    history: HistoryBuilder.v3(),
  })
  answerWorkflowApproval(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: WorkflowApprovalAnswerDto,
  ): Promise<void> {
    return this.service.answerApproval(auth, id, dto.answer);
  }

  @Get(':id/waiting')
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'Count waiting photos',
    description: 'How many photos are stopped in the workflow at a Wait, Ask me first or At most block.',
    history: HistoryBuilder.v3(),
  })
  getWorkflowWaiting(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WorkflowWaitingResponseDto> {
    return this.service.getWaiting(auth, id);
  }

  @Delete(':id/waiting')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.WorkflowUpdate })
  @Endpoint({
    summary: 'Cancel waiting photos',
    description: 'Forget the photos stopped in the workflow. None of their remaining steps run.',
    history: HistoryBuilder.v3(),
  })
  cancelWorkflowWaiting(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.cancelWaiting(auth, id);
  }

  @Post(':id/batches')
  @Authenticated({ permission: Permission.WorkflowUpdate })
  runWorkflow(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WorkflowBatchResponseDto> {
    return this.service.runBatch(auth, id);
  }

  @Get(':id/batches')
  @Authenticated({ permission: Permission.WorkflowRead })
  getWorkflowBatches(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WorkflowBatchResponseDto[]> {
    return this.service.getBatches(auth, id);
  }

  @Get(':id/batches/:batchId')
  @Authenticated({ permission: Permission.WorkflowRead })
  getWorkflowBatch(
    @Auth() auth: AuthDto,
    @Param() { id, batchId }: WorkflowBatchParamsDto,
  ): Promise<WorkflowBatchResponseDto> {
    return this.service.getBatch(auth, id, batchId);
  }

  @Post(':id/batches/:batchId/cancel')
  @Authenticated({ permission: Permission.WorkflowUpdate })
  cancelWorkflowBatch(
    @Auth() auth: AuthDto,
    @Param() { id, batchId }: WorkflowBatchParamsDto,
  ): Promise<WorkflowBatchResponseDto> {
    return this.service.cancelBatch(auth, id, batchId);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'Retrieve a workflow',
    description: 'Retrieve information about a specific workflow by its ID.',
    history: HistoryBuilder.v3(),
  })
  getWorkflow(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WorkflowResponseDto> {
    return this.service.get(auth, id);
  }

  @Get(':id/share')
  @Authenticated({ permission: Permission.WorkflowRead })
  @Endpoint({
    summary: 'Retrieve a workflow',
    description: 'Retrieve a workflow details without ids, default values, etc.',
    history: HistoryBuilder.v3(),
  })
  getWorkflowForShare(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<WorkflowShareResponseDto> {
    return this.service.share(auth, id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.WorkflowUpdate })
  @Endpoint({
    summary: 'Update a workflow',
    description:
      'Update the information of a specific workflow by its ID. This endpoint can be used to update the workflow name, description, trigger type, filters and actions order, etc.',
    history: new HistoryBuilder().added('v3.0.0').deprecated('v3', { replacementId: 'updateWorkflow' }),
  })
  updateWorkflow(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: WorkflowUpdateDto,
  ): Promise<WorkflowResponseDto> {
    return this.service.update(auth, id, dto);
  }

  @Patch(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.WorkflowUpdate })
  updateWorkflowV3(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: WorkflowUpdateDto,
  ): Promise<WorkflowResponseDto> {
    return this.service.update(auth, id, dto);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.WorkflowDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a workflow',
    description: 'Delete a workflow by its ID.',
    history: HistoryBuilder.v3(),
  })
  deleteWorkflow(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.delete(auth, id);
  }

  @Post(':id/runs/:runId/retry')
  @Authenticated({ permission: Permission.WorkflowUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Retry a workflow run',
    description:
      'Run a logged workflow run again, as its next attempt, for the photo or video that started it. The workflow must be enabled and able to run.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  retryWorkflowRun(@Auth() auth: AuthDto, @Param() { id, runId }: WorkflowRunParamsDto): Promise<void> {
    return this.service.retryRun(auth, id, runId);
  }

  @Get(':id/logs')
  @Authenticated({ permission: Permission.WorkflowLogs })
  @Endpoint({
    summary: 'Retrieve workflow logs',
    description: 'Retrieve logs of a workflows runs by ID',
    history: HistoryBuilder.v3(),
  })
  getWorkflowLogs(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: WorkflowGetLogsDto,
  ): Promise<WorkflowLogEntryDto[]> {
    return this.service.getLogs(auth, id, dto);
  }
}
