import type { IFuseOptions } from 'fuse.js';
import type { TimeValue } from 'bits-ui';
import type { Component, Snippet } from 'svelte';
import type { ActionReturn } from 'svelte/action';
import type {
  HTMLAnchorAttributes,
  HTMLAttributes,
  HTMLButtonAttributes,
  HTMLInputAttributes,
  HTMLLabelAttributes,
  HTMLTextareaAttributes,
} from 'svelte/elements';

export enum ChildKey {
  Field = 'field',
  HelperText = 'helped-text',
  AppShell = 'app-shell',
  AppShellHeader = 'app-shell-header',
  AppShellBar = 'app-shell-bar',
  AppShellSidebar = 'app-shell-sidebar',
  Card = 'card',
  CardHeader = 'card-header',
  CardBody = 'card-body',
  CardFooter = 'card-footer',
  ControlBar = 'control-bar',
  ControlBarHeader = 'control-bar-header',
  ControlBarContent = 'control-bar-content',
  ControlBarOverflow = 'control-bar-overflow',
  Modal = 'modal',
  ModalHeader = 'modal-header',
  ModalBody = 'modal-body',
  ModalFooter = 'modal-footer',
  Table = 'table',
  TableHeader = 'table-header',
  TableBody = 'table-body',
  TableFooter = 'table-footer',
}

export type Color = 'primary' | 'secondary' | 'success' | 'danger' | 'warning' | 'info';
export type TextColor = Color | 'muted';
export type TextVariant = 'italic';
export type FontWeight =
  | 'thin'
  | 'extra-light'
  | 'light'
  | 'normal'
  | 'medium'
  | 'semi-bold'
  | 'bold'
  | 'extra-bold'
  | 'black';
export type HeadingColor = TextColor;
export type Size = 'tiny' | 'small' | 'medium' | 'large' | 'giant';
export type ModalSize = Size | 'full';
export type ContainerSize = ModalSize;
export type MenuSize = ModalSize;
export type HeadingSize = Size | 'title';
export type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'p';
export type Shape = 'rectangle' | 'semi-round' | 'round';
export type Variants = 'filled' | 'outline' | 'ghost';
export type Gap = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export enum Theme {
  Light = 'light',
  Dark = 'dark',
}

export enum ThemePreference {
  Light = 'light',
  Dark = 'dark',
  System = 'system',
}

export enum MenuItemType {
  Divider = 'divider',
}

export type Translations = {
  cancel: string;
  close: string;
  confirm: string;
  expand: string;
  collapse: string;
  code_copy: string;
  code_copied: string;
  search_placeholder: string;
  search_no_results: string;
  prompt_default: string;
  show_password: string;
  hide_password: string;
  dark_theme: string;
  open_menu: string;
  command_palette_prompt_default: string;
  command_palette_to_select: string;
  command_palette_to_navigate: string;
  command_palette_to_close: string;
  command_palette_to_show_all: string;
  navigate_next: string;
  navigate_previous: string;
  open_calendar: string;
  toast_success_title: string;
  toast_info_title: string;
  toast_warning_title: string;
  toast_danger_title: string;
  save: string;
  supporter: string;
};

export type TranslationProps<T extends keyof Translations> = {
  [K in T]?: string;
};

export type IconLike = string | { path: string };
export type MaybeArray<T> = T | T[];
export type MaybePromise<T> = T | Promise<T>;
export type DateTimeLike = { toISO(): string | null };

export type Shortcut = {
  key: string;
  alt?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
};

export type ShortcutOptions<T = HTMLElement> = {
  shortcut: Shortcut;
  ignoreInputFields?: boolean;
  onShortcut: (event: KeyboardEvent & { currentTarget: T }) => unknown;
  preventDefault?: boolean;
};

export type NavbarVariant = 'compact';
export type NavbarProps = {
  title: string;
  href: string;
  active?: boolean;
  variant?: NavbarVariant;
  isActive?: () => boolean;
  icon?: IconLike | IconProps;
  activeIcon?: IconLike | IconProps;
  expanded?: boolean;
  items?: NavbarProps[] | Snippet;
  class?: string;
};

export type IconProps = {
  icon: IconLike;
  title?: string;
  description?: string;
  size?: string;
  color?: Color | 'currentColor' | string;
  indicator?: Color;
  flipped?: boolean;
  flopped?: boolean;
  spin?: boolean;
  class?: string;
  viewBox?: string;
  strokeWidth?: number;
  strokeColor?: string;
};

type ButtonOrAnchor =
  | ({ href?: never } & Omit<HTMLButtonAttributes, 'color' | 'size'>)
  | ({ href: string } & Omit<HTMLAnchorAttributes, 'color' | 'size'>);

type ButtonBase = {
  size?: Size;
  variant?: Variants;
  class?: string;
  color?: Color;
  shape?: Shape;
  loading?: boolean;
};

export type ButtonProps = ButtonBase & {
  ref?: HTMLElement | null;
  fullWidth?: boolean;
  leadingIcon?: IconLike;
  trailingIcon?: IconLike;
} & ButtonOrAnchor;

export type CloseButtonProps = {
  size?: Size;
  color?: Color;
  variant?: Variants;
  class?: string;
  translations?: TranslationProps<'close'>;
} & ButtonOrAnchor;

export type ContextMenuButtonProps = ButtonBase & {
  icon?: IconLike;
  position?: ContextMenuPosition;
  items: MenuItems;
  bottomItems?: Array<ActionItem | undefined>;
  translations?: TranslationProps<'open_menu'>;
} & Omit<HTMLButtonAttributes, 'color' | 'size'>;

export type IconButtonProps = ButtonBase & {
  icon: IconLike;
  flipped?: boolean;
  flopped?: boolean;
  indicator?: Color;
  'aria-label': string;
} & ButtonOrAnchor;

type StackBaseProps = {
  class?: string;
  children: Snippet;
  gap?: Gap;
  wrap?: boolean;
  fullWidth?: boolean;
  fullHeight?: boolean;
};

export type ChildData = { children?: Snippet; class?: string };
export type StackProps = StackBaseProps & { align?: 'start' | 'center' | 'end'; direction?: 'row' | 'column' };
export type HStackProps = StackBaseProps;
export type VStackProps = StackBaseProps;

export type LabelProps = {
  label?: string;
  class?: string;
  size?: Size;
  color?: TextColor;
  requiredIndicator?: boolean;
  children?: Snippet;
} & HTMLLabelAttributes;

export type FieldContext = {
  label?: string;
  description?: string;
  invalid?: boolean;
  disabled?: boolean;
  required?: boolean | 'indicator';
  readOnly?: boolean;
} & LabelProps;

export type TableSpacing = Size;
export type TableContext = { spacing?: TableSpacing; size?: Size; striped?: boolean };
export type IconOrSnippet = IconLike | Snippet<[disabled: boolean]>;

type BaseInputProps<T> = {
  ref?: HTMLInputElement | null;
  class?: string;
  size?: Size;
  value?: T;
  shape?: Shape;
  inputSize?: HTMLInputAttributes['size'];
  leadingIcon?: IconOrSnippet;
  trailingIcon?: IconOrSnippet;
  trailingText?: string;
  containerRef?: HTMLElement | null;
} & Omit<HTMLInputAttributes, 'size' | 'type' | 'value'>;

export type InputProps = BaseInputProps<string> & { type?: HTMLInputAttributes['type'] };
export type TimeInputProps = {
  ref?: HTMLInputElement | null;
  class?: string;
  size?: Size;
  value?: TimeValue;
  shape?: Shape;
  granularity?: 'hour' | 'minute' | 'second';
  leadingIcon?: IconOrSnippet;
  trailingIcon?: IconOrSnippet;
  containerRef?: HTMLElement | null;
  onChange?: (value?: TimeValue) => void;
  minValue?: TimeValue;
  maxValue?: TimeValue;
};
export type NumberInputProps = BaseInputProps<number | undefined>;
export type PasswordInputProps = BaseInputProps<string> & {
  translations?: TranslationProps<'show_password' | 'hide_password'>;
  isVisible?: boolean;
};
export type PinInputProps = {
  ref?: HTMLInputElement | null;
  class?: string;
  size?: Size;
  value?: string;
  shape?: Shape;
  autofocus?: boolean;
  disabled?: boolean;
  length?: number;
  password?: boolean;
  onComplete?: (value: string) => void;
};
export type TextareaProps = {
  ref?: HTMLTextAreaElement | null;
  containerRef?: HTMLElement | null;
  variant?: 'input' | 'ghost';
  class?: string;
  value?: string;
  size?: Size;
  shape?: Shape;
  grow?: boolean;
} & HTMLTextareaAttributes;

export type SelectOption<T extends string = string> = { label?: string; value: T; disabled?: boolean };
export type SelectCommonProps<T extends string> = {
  options: string[] | SelectOption<T>[];
  size?: Size;
  shape?: Shape;
  placeholder?: string;
  class?: string;
};
export type SelectProps<T extends string> = SelectCommonProps<T> & {
  value?: T;
  onChange?: (value: T) => void;
  onSelect?: (options: SelectOption<T>) => void;
};
export type MultiSelectProps<T extends string> = SelectCommonProps<T> & {
  values?: T[];
  onChange?: (values: T[]) => void;
  onSelect?: (options: SelectOption<T>[]) => void;
};

export type ToastWithId = ToastItem & { id: string };
type ToastOpenProps = {
  title?: string;
  description?: string;
  icon?: IconLike | false;
  button?: ToastButton | ((close: () => void) => ToastButton);
};
export type ToastContentProps = { color?: Color } & ToastOpenProps & {
  title?: string | Snippet;
  description?: string | Snippet;
  onClose?: () => void;
  children?: Snippet;
};
export type ToastContainerProps = { color?: Color; shape?: Shape; size?: ContainerSize } & Omit<
  HTMLAttributes<HTMLElement>,
  'title' | 'color' | 'size'
>;
export type ToastPanelProps = { items: Array<ToastWithId> } & HTMLAttributes<HTMLDivElement>;
export type ToastProps = ToastContentProps & ToastContainerProps;
type Closable = { onClose: () => void };
export type ToastCustom<T extends Closable = any> = { component: Component<T>; props: T };
export type ToastShow = ToastOpenProps & { color?: Color; shape?: Shape; size?: ContainerSize };
export type ToastOptions = { id?: string; timeout?: number; closable?: boolean };
export type ToastItem = ToastProps | ToastCustom;
export type ToastButton = {
  label: string;
  size?: Size;
  color?: Color;
  shape?: Shape;
  variant?: Variants;
  onclick: () => unknown;
};

export type MenuItems = Array<ActionItem | MenuItemType | undefined>;
export type MenuProps = {
  items: MenuItems;
  bottomItems?: Array<ActionItem | undefined>;
  size?: MenuSize;
} & HTMLAttributes<HTMLDivElement>;
export type ContextMenuPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export type ContextMenuBaseProps = MenuProps & { target: HTMLElement; position?: ContextMenuPosition };
export type ContextMenuProps = ContextMenuBaseProps & { onClose: () => void };
export type DatePickerProps = {
  onChange?: (date: DateTimeLike | undefined) => void;
  value?: DateTimeLike | undefined;
  minDate?: DateTimeLike;
  maxDate?: DateTimeLike;
  size?: Size;
  shape?: Shape;
  class?: string;
};

export type IfLike = { $if?: () => boolean };
export type ActionItemHandler<T extends ActionItem = ActionItem> = (item: T) => unknown | Promise<unknown>;
export type LinkItem = { title: string; description: string; href: string };
export type ActionItemTag = { value: string; color?: Color; shape?: Shape; class?: string };
export type ActionItem = {
  title: string;
  tags?: Array<string | ActionItemTag>;
  description?: string;
  text?: string | string[];
  highlights?: string[];
  icon?: IconLike;
  iconClass?: string;
  color?: Color;
  onAction: ActionItemHandler;
  shortcuts?: MaybeArray<Shortcut>;
  shortcutOptions?: { ignoreInputFields?: boolean; preventDefault?: boolean };
} & IfLike;

export type BreadcrumbsProps = { separator?: IconLike | { text: string }; items: BreadcrumbItem[] } & HTMLAttributes<HTMLElement>;
export type BreadcrumbItem = { href?: string } & ({ title: string; icon?: IconLike } | { title?: string; icon: IconLike });
export type CarouselImageItem = {
  title: string;
  href: string;
  src: string;
  alt?: string;
  id?: string;
  leftIcons?: IconLike[];
  rightIcons?: IconLike[];
};
export type ControlBarProps = {
  ref?: HTMLElement | null;
  closeIcon?: IconLike | Snippet;
  variant?: Variants;
  shape?: 'semi-round' | 'rectangle' | 'round';
  translations?: TranslationProps<'close'>;
  onClose?: () => void;
  children?: Snippet;
  closeOnEsc?: boolean;
  static?: boolean;
} & HTMLAttributes<HTMLElement>;
export type ActionBarProps = ControlBarProps & { actions?: ActionItem[]; overflowActions?: MenuItems };
export type ChildContext = { register: (key: ChildKey, data: () => ChildData) => () => void };
type LinkCommon = { class?: string; underline?: boolean } & Omit<HTMLAnchorAttributes, 'href'>;
export type LinkProps = { children?: Snippet; href: string } & LinkCommon;
export type GithubLinkType = 'issue' | 'pr' | 'discussion';
export type GithubLinkOptions = { org?: string; repo?: string; number?: number; type?: GithubLinkType };
export type GithubLinkProps = { icon?: boolean; size?: Size } & GithubLinkOptions & LinkCommon;
export type MarkdownAlertVariant = 'note' | 'tip' | 'important' | 'warning' | 'caution' | 'info' | 'success' | 'danger';
export type LogoSet = {
  stacked: { light: string; dark: string };
  unstacked: { light: string; dark: string };
  icon: string;
};
export type LogoVariants = 'stacked' | 'inline' | 'logo' | 'icon';

export type CommandPaletteTranslations = TranslationProps<
  | 'search_placeholder'
  | 'search_no_results'
  | 'command_palette_prompt_default'
  | 'command_palette_to_select'
  | 'command_palette_to_close'
  | 'command_palette_to_navigate'
  | 'command_palette_to_show_all'
>;
export type ActionProvider = { name?: string; types?: string[]; onSearch: (query?: string) => MaybePromise<ActionItem[]> };
export type ActionDefaultProviderOptions = Omit<ActionProvider, 'onSearch'> & {
  actions: ActionItem[];
  options?: IFuseOptions<ActionItem>;
};

export declare const ActionButton: Component<{
  action: ActionItem & { data?: { title?: string } };
  color?: Color;
  size?: Size;
  variant?: Variants;
  type?: 'icon' | 'button';
}>;
export declare const Alert: Component<{
  color?: Color;
  size?: Size;
  icon?: IconLike | false;
  shape?: 'round' | 'rectangle';
  title?: string;
  class?: string;
  duration?: number;
  closable?: boolean;
  controlled?: boolean;
  onClose?: () => void;
  children?: Snippet;
}>;
export declare const Badge: Component<
  {
    size?: Size;
    color?: Color;
    shape?: Shape;
    class?: string;
    translations?: TranslationProps<'close'>;
    onClose?: () => void;
    close?: Snippet;
    children?: Snippet;
  } & Omit<HTMLAttributes<HTMLSpanElement>, 'color'>
>;
export declare const Button: Component<ButtonProps, {}, 'ref'>;
export declare const Card: Component<
  HTMLAttributes<HTMLDivElement> & {
    ref?: HTMLElement | null;
    color?: Color;
    shape?: 'round' | 'rectangle';
    expanded?: boolean;
    expandable?: boolean;
    children: Snippet;
  },
  {},
  'ref' | 'expanded'
>;
export declare const CardBody: Component<ChildData>;
export declare const CardFooter: Component<ChildData>;
export declare const CardHeader: Component<ChildData>;
export declare const CardTitle: Component<{ tag?: HeadingTag; class?: string; size?: HeadingSize; children: Snippet }>;
export declare const CloseButton: Component<CloseButtonProps>;
export declare const CommandPaletteDefaultProvider: Component<ActionDefaultProviderOptions>;
export declare const CommandPaletteProvider: Component<{ providers: ActionProvider[] }>;
export declare const ConfirmModal: Component<{
  title?: string;
  icon?: string | boolean;
  prompt?: string | Snippet;
  confirmText?: string;
  confirmColor?: Color;
  disabled?: boolean;
  size?: ModalSize;
  onClose: (confirmed: boolean) => void;
}>;
export declare const Container: Component<{ size?: Size | 'full'; class?: string; center?: boolean; children?: Snippet }>;
export declare const ContextMenuButton: Component<ContextMenuButtonProps>;
export declare const ControlBar: Component<ControlBarProps, {}, 'ref'>;
export declare const ControlBarContent: Component<ChildData>;
export declare const ControlBarHeader: Component<ChildData>;
export declare const ControlBarOverflow: Component<ChildData>;
export declare const ControlBarTitle: Component<{
  tag?: HeadingTag;
  class?: string;
  size?: HeadingSize;
  color?: Color;
  fontWeight?: FontWeight;
  children: Snippet;
}>;
export declare const Field: Component<FieldContext & { class?: string; children: Snippet }>;
export declare const FormModal: Component<{
  title: string;
  icon?: string | boolean;
  submitText?: string;
  submitColor?: Color;
  cancelText?: string;
  cancelColor?: Color;
  disabled?: boolean;
  size?: ModalSize;
  preventDefault?: boolean;
  onClose: () => void;
  onOpenAutoFocus?: (event: Event) => void;
  onReset?: (event: Event) => void;
  onSubmit: (event: SubmitEvent) => void | Promise<void>;
  children: Snippet<[{ formId: string }]>;
}>;
export declare const GithubLink: Component<GithubLinkProps>;
export declare const Heading: Component<
  {
    tag?: HeadingTag;
    size?: HeadingSize;
    color?: HeadingColor;
    fontWeight?: FontWeight;
    variant?: TextVariant;
    class?: string;
    children: Snippet;
  } & HTMLAttributes<HTMLElement>
>;
export declare const Icon: Component<IconProps & HTMLAttributes<EventTarget>>;
export declare const IconButton: Component<IconButtonProps>;
export declare const Input: Component<InputProps, {}, 'ref' | 'containerRef' | 'value'>;
export declare const Kbd: Component<{ size?: Size; class?: string; children?: Snippet } & HTMLAttributes<HTMLElement>>;
export declare const Label: Component<LabelProps>;
export declare const Link: Component<LinkProps>;
export declare const LoadingSpinner: Component<{ size?: Size; color?: Color; class?: string }>;
export declare const Logo: Component<{ size?: Size | 'landing'; variant?: LogoVariants; class?: string }>;
export declare const Modal: Component<{
  title?: string;
  icon?: string | boolean;
  size?: ModalSize;
  class?: string;
  closeOnEsc?: boolean;
  closeOnBackdropClick?: boolean;
  focusOnOpen?: boolean;
  children: Snippet;
  onClose?: () => void;
  onEscapeKeydown?: (event: KeyboardEvent) => void;
  onOpenAutoFocus?: (event: Event) => void;
}>;
export declare const ModalBody: Component<ChildData>;
export declare const ModalFooter: Component<ChildData>;
export declare const ModalHeader: Component<ChildData>;
export declare const PasswordInput: Component<PasswordInputProps, {}, 'value' | 'isVisible'>;
export declare const PinInput: Component<PinInputProps, {}, 'value'>;
export declare const HStack: Component<HStackProps>;
export declare const Stack: Component<StackProps>;
export declare const SupporterBadge: Component<{
  effect?: 'hover' | 'always';
  text?: string;
  size?: Size;
  class?: string;
  center?: boolean;
  children?: Snippet;
}>;
export declare const Text: Component<
  {
    size?: Size;
    color?: TextColor;
    fontWeight?: FontWeight;
    variant?: TextVariant;
    inline?: boolean;
    class?: string;
    children?: Snippet;
  } & HTMLAttributes<HTMLElement>
>;
export declare const Textarea: Component<TextareaProps, {}, 'ref' | 'containerRef' | 'value'>;
export declare const Toast: Component<ToastProps>;
export declare const ToastContainer: Component<ToastContainerProps>;
export declare const ToastContent: Component<ToastContentProps>;
export declare const ToastPanel: Component<ToastPanelProps>;
export declare const Tooltip: Component<
  {
    open?: boolean;
    text?: string | null;
    child: Snippet<[{ props: Record<string, unknown> }]>;
    delayDuration?: number;
    disableHoverableContent?: boolean;
    disableCloseOnTriggerClick?: boolean;
    ignoreNonKeyboardFocus?: boolean;
    disabled?: boolean;
    onOpenChange?: (open: boolean) => void;
    onOpenChangeComplete?: (open: boolean) => void;
  },
  {},
  'open'
>;
export declare const TooltipProvider: Component<{ delayDuration?: number; children?: Snippet }>;

export declare const shortcutLabel: (shortcut: Shortcut) => string;
export declare const shouldIgnoreEvent: (event: KeyboardEvent | ClipboardEvent) => boolean;
export declare const matchesShortcut: (event: KeyboardEvent, shortcut: Shortcut) => boolean;
export declare const renderKeyboardEvent: (item: {
  key: string;
  code: string;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
}) => { key: string } | { icon: IconLike };
export declare const renderShortcut: (shortcut: Shortcut) => Array<{ key: string } | { icon: IconLike }>;
export declare const shortcut: <T extends HTMLElement | Window>(
  node: T,
  option: ShortcutOptions<T>,
) => ActionReturn<ShortcutOptions<T>>;
export declare const shortcuts: <T extends HTMLElement | Window>(
  node: T,
  options: ShortcutOptions<T>[],
) => ActionReturn<ShortcutOptions<T>[]>;

export declare const defaultProvider: (options: ActionDefaultProviderOptions) => {
  name: string | undefined;
  types: string[] | undefined;
  onSearch: (query?: string) => ActionItem[];
};
export declare const commandPaletteManager: {
  readonly isEnabled: boolean;
  readonly results: Array<{ provider: ActionProvider; items: Array<ActionItem & { id: string }> }>;
  readonly selectedItem: (ActionItem & { id: string }) | undefined;
  isSelected(item: { id: string }): boolean;
  enable(): void;
  setTranslations(translations?: CommandPaletteTranslations): void;
  queryUpdate(query: string): void;
  open(initialQuery?: string): void;
  navigateUp(): void;
  navigateDown(): void;
  loadAllItems(): void;
  addProvider(provider: ActionProvider): () => void;
};
export declare const logoManager: {
  logos: LogoSet;
  getLogo(variant: LogoVariants, theme: Theme): string;
  setLogo(logos: LogoSet): void;
  resetLogos(): void;
};
export declare const menuManager: {
  show(props: ContextMenuBaseProps): Promise<void>;
};

type OnCloseData<T> = T extends { onClose: (data: infer R) => void }
  ? unknown extends R
    ? void
    : R
  : T extends { onClose: (data?: infer R) => void }
    ? R | undefined
    : never;
type ExtendsEmptyObject<T> = keyof T extends never ? never : T;
type StripParamIfOptional<T> = T extends void ? [] : [T];
type OptionalParamIfEmpty<T> = ExtendsEmptyObject<T> extends never ? [] | [Record<string, never> | undefined] : [T];

export declare const modalManager: {
  show<T extends object>(
    component: Component<T>,
    ...props: OptionalParamIfEmpty<Omit<T, 'onClose'>>
  ): Promise<OnCloseData<T>>;
  open<T extends object, K = OnCloseData<T>>(
    component: Component<T>,
    ...props: OptionalParamIfEmpty<Omit<T, 'onClose'>>
  ): {
    onClose: Promise<K>;
    close: (...args: StripParamIfOptional<K>) => Promise<void>;
  };
  showDialog(options: {
    title?: string;
    icon?: string | boolean;
    prompt?: string | Snippet;
    confirmText?: string;
    confirmColor?: Color;
    disabled?: boolean;
    size?: ModalSize;
  }): Promise<boolean>;
};

export declare const themeManager: {
  readonly prefersDark: boolean;
  readonly preference: ThemePreference;
  readonly value: Theme;
  toggle(): void;
  setPreference(preference: ThemePreference): void;
};

export declare const isCustomToast: (item: ToastItem) => item is ToastCustom;
export declare const toastManager: {
  show(item: ToastShow, options?: ToastOptions): void;
  custom(item: ToastCustom, options?: ToastOptions): void;
  setOptions(options: Omit<ToastPanelProps, 'items'>): void;
  open(item: ToastItem, options?: ToastOptions): void;
  mount(): Promise<void>;
  unmount(): Promise<void>;
  primary(item?: string | ToastShow, options?: ToastOptions): void;
  success(item?: string | ToastShow, options?: ToastOptions): void;
  info(item?: string | ToastShow, options?: ToastOptions): void;
  warning(item?: string | ToastShow, options?: ToastOptions): void;
  danger(item?: string | ToastShow, options?: ToastOptions): void;
};

export declare const translate: <K extends keyof Translations>(
  key: K,
  overrides?: Partial<Record<K, string>>,
) => string;
export declare const t: typeof translate;
export declare const setTranslations: (newTranslations: Partial<Translations>) => void;
export declare const getLocale: () => string | undefined;
export declare const setLocale: (newLocale: string | undefined) => void;
export declare const isModalOpen: () => boolean;

export * from './byte-units.js';
export * from './common.js';
export * from './persisted.js';
