import {
  WorkflowTrigger,
  type PluginTemplateResponseDto,
  type TagResponseDto,
  type UserPlaceResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { clearWorkflowReferenceNames } from '$lib/frameleaf/workflow-references';
import { renderWithTooltips } from '$tests/helpers';
import en from '../../../../../../i18n/en.json';
import AutomationBlanks from './AutomationBlanks.svelte';

const homeTag: PluginTemplateResponseDto = {
  key: 'frameleaf-plugin-core#home-tag',
  title: 'Tag photos taken at home',
  description: 'Taken at a place you choose',
  trigger: WorkflowTrigger.AssetCreate,
  uiHints: [],
  source: { filter: {} },
  steps: [{ method: 'core#assetAddTags', config: { tags: [] } }],
  blanks: [
    {
      key: 'place',
      kind: 'place',
      label: 'Your home place',
      path: 'source.filter.namedPlaceIds.any',
    },
    { key: 'tag', kind: 'tag', label: 'Tag to add', path: 'steps.0.config.tags' },
  ],
};

const portfolio: PluginTemplateResponseDto = {
  key: 'frameleaf-plugin-core#portfolio',
  title: 'Five stars to the portfolio',
  description: 'Rated 5 stars, taken with a camera you choose',
  trigger: WorkflowTrigger.AssetChanged,
  uiHints: [],
  source: { filter: { rating: { eq: 5 } } },
  steps: [{ method: 'core#assetAddToAlbums', config: { albumName: 'Portfolio', albumIds: [] } }],
  blanks: [{ key: 'camera', kind: 'text', label: 'Camera model', path: 'source.filter.model.like' }],
};

const tag = (id: string, value: string): TagResponseDto => ({
  id,
  name: value,
  value,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
});

const place = (id: string, name: string): UserPlaceResponseDto =>
  ({
    id,
    name,
    latitude: 0,
    longitude: 0,
    radiusMeters: 200,
    createdAt: '2026-12-07T00:00:00.000Z',
  }) as UserPlaceResponseDto;

beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal('visualViewport', null);
});
afterAll(() => vi.unstubAllGlobals());

beforeEach(() => {
  addMessages('dev', en);
  vi.resetAllMocks();
  clearWorkflowReferenceNames();
});

describe('AutomationBlanks', () => {
  it('focuses the first field and keeps Continue off until the blank is answered', async () => {
    const onContinue = vi.fn();
    const onCancel = vi.fn();
    renderWithTooltips(AutomationBlanks, {
      template: portfolio,
      title: 'Five stars to the portfolio',
      onContinue,
      onCancel,
    });

    const field = screen.getByLabelText(en.automation_template_blank_portfolio_camera);
    await waitFor(() => expect(field).toHaveFocus());
    const proceed = screen.getByRole('button', { name: en.automation_template_blanks_continue });
    expect(proceed).toBeDisabled();

    await fireEvent.input(field, { target: { value: ' '.repeat(3) } });
    expect(proceed).toBeDisabled();

    await fireEvent.input(field, { target: { value: 'X-T5' } });
    expect(proceed).toBeEnabled();

    await fireEvent.click(proceed);
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith({ camera: 'X-T5' }));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('asks for a named place and a tag with the app pickers, each as a list of ids', async () => {
    sdkMock.getUserPlaces.mockResolvedValue([place('pl1', 'Home'), place('pl2', 'Cabin')]);
    sdkMock.searchTags.mockResolvedValue([tag('t1', 'Home'), tag('t2', 'Holiday')]);
    const onContinue = vi.fn();
    renderWithTooltips(AutomationBlanks, {
      template: homeTag,
      title: 'Tag photos taken at home',
      onContinue,
      onCancel: vi.fn(),
    });

    // the first blank's picker has the cursor, with its list open
    const placePicker = screen.getByRole('combobox', { name: en.automation_template_blank_home_tag_place });
    await waitFor(() => expect(placePicker).toHaveFocus());
    const proceed = screen.getByRole('button', { name: en.automation_template_blanks_continue });
    await fireEvent.click(await screen.findByRole('option', { name: 'Cabin' }));
    expect(proceed).toBeDisabled();

    const tagPicker = screen.getByRole('combobox', { name: en.automation_template_blank_home_tag_tag });
    await fireEvent.focus(tagPicker);
    await fireEvent.click(await screen.findByRole('option', { name: 'Holiday' }));
    expect(sdkMock.searchTags).toHaveBeenCalled();
    expect(proceed).toBeEnabled();

    await fireEvent.click(proceed);
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith({ place: ['pl2'], tag: ['t2'] }));
  });

  it('says so when there are no named places to choose from', async () => {
    sdkMock.getUserPlaces.mockResolvedValue([]);
    renderWithTooltips(AutomationBlanks, {
      template: homeTag,
      title: 'Tag photos taken at home',
      onContinue: vi.fn(),
      onCancel: vi.fn(),
    });

    expect(await screen.findByText(en.automation_template_blanks_no_places)).toBeInTheDocument();
  });

  it('keeps showing the chosen tag after a search that leaves it out (FL-1970)', async () => {
    const downloads: PluginTemplateResponseDto = {
      ...homeTag,
      key: 'frameleaf-plugin-core#downloads',
      source: { filter: {} },
      blanks: [homeTag.blanks![1]],
    };
    sdkMock.searchTags.mockResolvedValue([tag('t1', 'Home'), tag('t2', 'Holiday')]);
    renderWithTooltips(AutomationBlanks, {
      template: downloads,
      title: 'Tag downloaded images',
      onContinue: vi.fn(),
      onCancel: vi.fn(),
    });
    const picker = screen.getByRole('combobox', { name: en.automation_template_blank_downloads_tag });
    await fireEvent.focus(picker);
    await fireEvent.click(await screen.findByRole('option', { name: 'Holiday' }));
    await fireEvent.focusOut(picker);

    sdkMock.searchTags.mockResolvedValue([tag('t1', 'Home')]);
    await fireEvent.focus(picker);
    await waitFor(() => expect(sdkMock.searchTags).toHaveBeenCalledTimes(2));
    await screen.findByRole('option', { name: 'Home' });
    // the chosen tag is still offered, and the field still shows it
    expect(screen.getByRole('option', { name: 'Holiday' })).toBeInTheDocument();
    await fireEvent.focusOut(picker);
    await waitFor(() => expect(picker).toHaveValue('Holiday'));
    expect(screen.getByRole('button', { name: en.automation_template_blanks_continue })).toBeEnabled();
  });

  it('makes the tag a template asks for when there is none to choose (FL-2316)', async () => {
    const downloads: PluginTemplateResponseDto = {
      ...homeTag,
      key: 'frameleaf-plugin-core#downloads',
      source: { filter: {} },
      blanks: [homeTag.blanks![1]],
    };
    sdkMock.searchTags.mockResolvedValue([]);
    sdkMock.upsertTags.mockResolvedValue([tag('t9', 'Downloads')]);
    const onContinue = vi.fn();
    renderWithTooltips(AutomationBlanks, {
      template: downloads,
      title: 'Tag downloaded images',
      onContinue,
      onCancel: vi.fn(),
    });
    const picker = screen.getByRole('combobox', { name: en.automation_template_blank_downloads_tag });
    await fireEvent.focus(picker);
    await fireEvent.input(picker, { target: { value: 'Downloads' } });
    await fireEvent.click(await screen.findByRole('option', { name: 'Create tag “Downloads”' }));

    expect(sdkMock.upsertTags).toHaveBeenCalledExactlyOnceWith({ tagUpsertDto: { tags: ['Downloads'] } });
    const proceed = screen.getByRole('button', { name: en.automation_template_blanks_continue });
    await waitFor(() => expect(proceed).toBeEnabled());
    await waitFor(() => expect(picker).toHaveValue('Downloads'));
    await fireEvent.click(proceed);
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith({ tag: ['t9'] }));
  });

  it('continues when the form is sent, so Enter in a field works', async () => {
    const onContinue = vi.fn();
    renderWithTooltips(AutomationBlanks, {
      template: portfolio,
      title: 'Five stars to the portfolio',
      onContinue,
      onCancel: vi.fn(),
    });
    const field = screen.getByLabelText(en.automation_template_blank_portfolio_camera);
    await fireEvent.input(field, { target: { value: 'X-T5' } });
    const proceed = screen.getByRole('button', { name: en.automation_template_blanks_continue });
    expect(proceed).toHaveAttribute('type', 'submit');
    expect(proceed.getAttribute('form')).toBe(field.closest('form')?.id);

    await fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith({ camera: 'X-T5' }));
  });

  it('asks for a blank of a kind it does not know as text (FL-1970)', async () => {
    const onContinue = vi.fn();
    renderWithTooltips(AutomationBlanks, {
      template: {
        ...portfolio,
        blanks: [{ key: 'lens', kind: 'lens', label: 'Lens name', path: 'source.filter.lensModel.like' }],
      },
      title: 'Five stars to the portfolio',
      onContinue,
      onCancel: vi.fn(),
    });

    const field = screen.getByRole('textbox', { name: 'Lens name' });
    await fireEvent.input(field, { target: { value: '35mm' } });
    await fireEvent.click(screen.getByRole('button', { name: en.automation_template_blanks_continue }));
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith({ lens: '35mm' }));
  });

  it('shows the person blank’s own label above the person picker (FL-1970)', async () => {
    sdkMock.getPeoplePicker.mockResolvedValue({ people: [], hasNextPage: false } as never);
    renderWithTooltips(AutomationBlanks, {
      template: {
        ...portfolio,
        blanks: [{ key: 'who', kind: 'person', label: 'Who is in them', path: 'source.filter.personIds.any' }],
      },
      title: 'Five stars to the portfolio',
      onContinue: vi.fn(),
      onCancel: vi.fn(),
    });

    const label = screen.getByText('Who is in them');
    expect(label).toBeVisible();
    expect(screen.getByRole('group', { name: 'Who is in them' })).toBeInTheDocument();
    await waitFor(() => expect(sdkMock.getPeoplePicker).toHaveBeenCalled());
  });

  it('closes on Cancel without answers', async () => {
    const onContinue = vi.fn();
    const onCancel = vi.fn();
    renderWithTooltips(AutomationBlanks, {
      template: portfolio,
      title: 'Five stars to the portfolio',
      onContinue,
      onCancel,
    });
    await fireEvent.input(screen.getByLabelText(en.automation_template_blank_portfolio_camera), {
      target: { value: 'X-T5' },
    });

    await fireEvent.click(screen.getAllByRole('button', { name: en.cancel }).at(-1)!);

    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
    expect(onContinue).not.toHaveBeenCalled();
  });
});
