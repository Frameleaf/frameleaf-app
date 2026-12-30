<script lang="ts">
  /**
   * Frameleaf first-run setup (FL-176): the prototype's `FirstRunSetup`
   * (`design/frameleaf/template/src/FirstRunSetup.jsx`). Two administrator flows share one always-dark
   * stage — a new server, and the first Frameleaf launch on an existing library — with the chapter
   * rail, the logo intro, step slide/fade and count-ups. Motion is gated on
   * `mediaQueryManager.reducedMotion` (plain fades).
   *
   * Progress is saved after every change: in this browser, and on the server once an administrator
   * is signed in. Passwords live only in `secrets` and go straight to the sign-up and login calls.
   * Finishing writes the choices to the server settings, then asks the server to finish, which
   * re-checks the administrator and the library location.
   */
  import { goto } from '$app/navigation';
  import AuthPasswordField from '$lib/components/frameleaf/AuthPasswordField.svelte';
  import AuthPasswordQuality from '$lib/components/frameleaf/AuthPasswordQuality.svelte';
  import Brand from '$lib/components/frameleaf/Brand.svelte';
  import CountUp from '$lib/components/frameleaf/CountUp.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import SetupAdminSecurity from '$lib/components/frameleaf/setup/SetupAdminSecurity.svelte';
  import SetupChange from '$lib/components/frameleaf/setup/SetupChange.svelte';
  import SetupChoiceCard from '$lib/components/frameleaf/setup/SetupChoiceCard.svelte';
  import SetupDesktop from '$lib/components/frameleaf/setup/SetupDesktop.svelte';
  import SetupFrameleafAccount from '$lib/components/frameleaf/setup/SetupFrameleafAccount.svelte';
  import SetupFrameleafLink from '$lib/components/frameleaf/setup/SetupFrameleafLink.svelte';
  import SetupHousehold from '$lib/components/frameleaf/setup/SetupHousehold.svelte';
  import SetupRestoreBackup from '$lib/components/frameleaf/setup/SetupRestoreBackup.svelte';
  import { cloudPlanPrice, formatUsd } from '$lib/frameleaf/cloud';
  import SetupImports from '$lib/components/frameleaf/setup/SetupImports.svelte';
  import SetupLogoIntro from '$lib/components/frameleaf/setup/SetupLogoIntro.svelte';
  import SetupRadio from '$lib/components/frameleaf/setup/SetupRadio.svelte';
  import SetupRecommended from '$lib/components/frameleaf/setup/SetupRecommended.svelte';
  import SetupSwitch from '$lib/components/frameleaf/setup/SetupSwitch.svelte';
  import { stageOut, staggerIn, stepIn } from '$lib/components/frameleaf/setup/setup-motion';
  import { findCloudBackup, type FoundCloudBackup } from '$lib/frameleaf/cloud-backup-discovery';
  import {
    accountToolSections,
    applySetupChoices,
    chapterCount,
    chapterIndex,
    clearLocalSetup,
    defaultAdminSecurity,
    DESKTOP_ITEMS_PER_HOUR,
    desktopScanAffinity,
    firstInvalidStep,
    flowSteps,
    goToStep,
    holdsScan,
    householdInvites,
    itemsPerHour,
    KEEP_LAYOUT,
    KEEP_MODEL,
    keepsUnlistedModel,
    layoutPattern,
    layoutPresets,
    modelTiers,
    needsReindex,
    processingOptions,
    recommendedTier,
    reindexHours,
    resolveSetupLink,
    saveLocalSetup,
    scanComparison,
    serverEmbeddingMs,
    serverHardwareSummary,
    setDesktop,
    setLinked,
    signedInDesktop,
    setupChapters,
    SETUP_THEME,
    showsRequired,
    themeAfterSetup,
    toProgress,
    validateStep,
    settleFinishTier,
    settleLoadedTier,
    type AdminSecurityChoice,
    type SetupChoices,
    type SetupState,
    readableModelName,
  } from '$lib/frameleaf/first-run-setup';
  import { ceremonyProblem, passkeysInThisBrowser } from '$lib/frameleaf/passkeys';
  import { downloadRecoveryCodes, recoveryCodesText, twoStepRefusal } from '$lib/frameleaf/two-step';
  import { appOrigin } from '$lib/utils/base-path';
  import { forgetMessages } from '$lib/frameleaf/forget-messages.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
  import { placePath } from '$lib/frameleaf/place-path';
  import { pointTo } from '$lib/frameleaf/point-to';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { saveNotificationLanguage } from '$lib/frameleaf/notification-language';
  import { formatCount as formatNumber } from '$lib/frameleaf/number-format';
  import { renderStorageTemplate } from '$lib/frameleaf/onboarding';
  import '$lib/frameleaf/auth.css';
  import '$lib/frameleaf/first-run-setup.css';
  import '$lib/frameleaf/tokens.css';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { DURATION, ICON_SIZE, STAGGER_MS } from '$lib/frameleaf/tokens';
  import { forConfigSave } from '$lib/frameleaf/credentials';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { lang, locale } from '$lib/stores/preferences.store';
  import { writeToClipboard } from '$lib/utils';
  import { getByteUnitString } from '$lib/utils/byte-units';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { convertBCP47, languageChoices, languageCodeFor, setLanguage } from '$lib/utils/i18n';
  import {
    CloudTourEnding,
    createUserAdmin,
    createUserSetupLinkAdmin,
    enableTwoFactor,
    finishFrameleafSetup,
    FrameleafSetupFlow,
    getConfig,
    getFrameleafSetupLibrary,
    getFrameleafSetupStorage,
    getHardwareCheck,
    getPasskeyRegistrationOptions,
    getSummary,
    getWorkerInventory,
    HardwareBackend,
    login,
    LookDesign,
    markCloudTourSeen,
    QueueCommand,
    QueueName,
    registerPasskey,
    runQueueCommandLegacy,
    searchUsersAdmin,
    setDesktopAffinity,
    setUserOnboarding,
    setupTwoFactor,
    signUpAdmin,
    updateConfig,
    updateFrameleafSetup,
    type AdminConfigDto,
    type FrameleafSetupLibraryResponseDto,
    type FrameleafSetupStorageResponseDto,
    type HardwareCheckResponseDto,
    type PasskeyCredentialDto,
    type UserAdminResponseDto,
    type WorkerDesktopHelperDto,
    getLicenseProducts,
  } from '@frameleaf/sdk';
  import {
    WebAuthnAbortService,
    startRegistration,
    type PublicKeyCredentialCreationOptionsJSON,
  } from '@simplewebauthn/browser';
  import { Icon, ThemePreference, themeManager } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiAccountOutline,
    mdiAlertCircleOutline,
    mdiAlertOutline,
    mdiArrowLeft,
    mdiArrowRight,
    mdiBackupRestore,
    mdiCheck,
    mdiCheckCircle,
    mdiChip,
    mdiClockOutline,
    mdiCloudCheckOutline,
    mdiCloudOutline,
    mdiContentCopy,
    mdiDatabaseCheckOutline,
    mdiFolderOutline,
    mdiFolderSearchOutline,
    mdiHarddisk,
    mdiImageAlbum,
    mdiImageBrokenVariant,
    mdiImageMultipleOutline,
    mdiInformationOutline,
    mdiLaptop,
    mdiLoading,
    mdiMoonWaningCrescent,
    mdiMovieEditOutline,
    mdiPauseCircleOutline,
    mdiRefresh,
    mdiServerOutline,
    mdiShieldCheck,
    mdiShieldCheckOutline,
    mdiShieldLockOutline,
    mdiShieldOutline,
    mdiSprout,
    mdiTimerSandComplete,
    mdiTranslate,
    mdiWhiteBalanceSunny,
  } from '@mdi/js';
  import { onDestroy, onMount, tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  const WHATS_NEW = [
    [mdiMovieEditOutline, 'frameleaf_setup_new_studio', 'frameleaf_setup_new_studio_body'],
    [mdiShieldCheckOutline, 'frameleaf_setup_new_care', 'frameleaf_setup_new_care_body'],
    [mdiCloudOutline, 'frameleaf_setup_new_cloud', 'frameleaf_setup_new_cloud_body'],
  ] as const;

  /** After a failed Continue on the administrator form: the first field that needs attention. */
  const focusFirstInvalid = () =>
    document.querySelector<HTMLElement>('#frs-account-form [aria-invalid="true"]')?.focus();

  /** A line of copy as its sentences, so each can keep to a row of its own; one piece when it has none. */
  const sentences = (text: string) => {
    const parts = (text.match(/[^.!?。！？]+[.!?。！？]*/gu) ?? []).map((part) => part.trim()).filter(Boolean);
    return parts.length > 0 ? parts : [text];
  };

  /** Frameleaf 2.0 (FL-2497): one column of words beside one photo. The steps themselves are the same. */
  const two = $derived(look2Pages.setup);

  type Props = { initial: SetupState; authenticated: boolean };
  const { initial, authenticated }: Props = $props();

  // svelte-ignore state_referenced_locally
  let setup = $state<SetupState>(initial);
  // svelte-ignore state_referenced_locally
  let signedIn = $state(authenticated);
  let secrets = $state({ email: '', password: '', confirm: '' });
  /** FL-2381: second sign-in step state for the new-server admin; codes and secrets never enter saved progress. */
  let passkeyAvailable = $state(true);
  let passkeyAdded = $state(false);
  let authenticatorAdded = $state(false);
  let totpSetup = $state<{ otpauthUri: string; secret: string } | null>(null);
  let totpCode = $state('');
  let recoveryCodes = $state<string[]>([]);
  let securityError = $state('');
  let securityBusy = $state(false);
  /** True after `signUpAdmin` + `login` until the account step finishes and refreshes the app session. */
  let accountSessionPending = $state(false);
  let chosenLook = $state<{ design: LookDesign; view: typeof look.view } | null>(null);
  let errors = $state<Record<string, string>>({});
  let formError = $state('');
  forgetMessages(
    () => ({
      email: [secrets.email, errors.email],
      password: [secrets.password, errors.password],
      confirm: [`${secrets.password}\n${secrets.confirm}`, errors.confirm],
      name: [setup.choices.adminName, errors.name],
      household: [JSON.stringify(setup.choices.household), errors.household],
    }),
    (field) => (errors[field] = ''),
  );
  let direction = $state(1);
  let introReady = $state(false);
  /** The welcome figures start counting as the logo lands, one after another. */
  const countDelay = (index: number) => DURATION.pop + index * STAGGER_MS;
  let busy = $state(false);
  /** What Continue is waiting on, so the button can say it (the account step's two long calls). */
  let busyWith = $state<'' | 'account' | 'sign-in'>('');
  /** Where "Open Frameleaf" has got to: each named step shows on the button as its call runs. */
  let finishPhase = $state<'' | 'saving' | 'starting' | 'opening'>('');
  let choicesSaved = $state(false);
  let heading = $state<HTMLHeadingElement>();
  let stage = $state<HTMLElement>();
  /** True while the library, health and hardware requests are out, so nothing reads as zero meanwhile. */
  // svelte-ignore state_referenced_locally
  let serverLoading = $state(authenticated);

  let storage = $state<FrameleafSetupStorageResponseDto | null>(null);
  let config = $state<AdminConfigDto | null>(null);
  let library = $state<FrameleafSetupLibraryResponseDto | null>(null);
  /** Whether the welcome figures count up: only when they arrive while the intro is still running. */
  let countLibrary = $state(true);
  let health = $state<{ missing: number; damaged: number } | null>(null);
  let hardware = $state<HardwareCheckResponseDto | null>(null);
  let users = $state<UserAdminResponseDto[]>([]);
  let backup = $state<FoundCloudBackup | null>(null);
  /** FL-2378: the Frameleaf Desktop signed in to this server, once one is. */
  let computer = $state<WorkerDesktopHelperDto | null>(null);
  /** Computers passed over with "Use another computer"; they don't count as signed in again this visit. */
  const passedOver = new Set<string>();
  /** How often the Desktop step asks the server whether a Desktop has signed in. */
  const DESKTOP_POLL_MS = 5000;

  const steps = $derived(flowSteps(setup.flow));
  const current = $derived(steps[setup.step]);
  const choices = $derived(setup.choices);
  const linked = $derived(choices.linked);
  const context = $derived({ secrets, storageWritable: storage ? storage.writable : null });
  const chapterAt = $derived(chapterIndex(current.chapter));
  /**
   * How far the rail's line is drawn: to the current chapter, and on to the next one the moment
   * the account chapter's link to Frameleaf lands, so the success reads as progress.
   */
  const railProgress = $derived(
    Math.min(chapterAt + (linked && current.chapter === 'account' ? 1 : 0), setupChapters.length - 1) /
      (setupChapters.length - 1),
  );
  const last = $derived(setup.step === steps.length - 1);
  const blocked = $derived(!validateStep(setup, current.id, context).ok);

  /** Frameleaf 2.0: the folder's permissions were put right, so look again without starting over. */
  let storageChecking = $state(false);
  const checkStorage = async () => {
    const step = setup.step;
    storageChecking = true;
    formError = '';
    try {
      storage = await getFrameleafSetupStorage();
    } catch (error) {
      if (setup.step === step) {
        formError = getServerErrorMessage(error) || $t('frameleaf_setup_error_generic');
      }
    } finally {
      storageChecking = false;
    }
    // The button was off meanwhile, and is gone when all is well: the focus goes to it, or on to Continue.
    await tick();
    if (setup.step === step && (!document.activeElement || document.activeElement === document.body)) {
      document.querySelector<HTMLElement>('.su2-check-again, .frs-nav > div .button')?.focus();
    }
  };

  /** Frameleaf 2.0: why Continue did not go on, at the part that holds it up. */
  const pointToProblem = () => {
    switch (current.id) {
      case 'admin-sign-in': {
        return pointTo(errors.email ? '#frs-gate-email' : '#frs-gate-password');
      }
      case 'library': {
        return pointTo('.frs-location');
      }
      case 'household': {
        return pointTo('.frs-household .auth-error');
      }
      default: {
        return pointTo('#frs-account-form [aria-invalid="true"]');
      }
    }
  };
  const goWithoutDesktop = () => {
    setup = setDesktop(setup, 'hold');
    if (look.isV2) {
      // This button is gone now: on to the two ways it opened.
      void tick().then(() => document.querySelector<HTMLElement>('.frs-desktop-skip input:checked')?.focus());
    }
  };
  const checkStep = () => {
    const check = validateStep(setup, current.id, context);
    if (!look.isV2 || current.id !== 'admin-sign-in' || signedIn) {
      return check;
    }
    // One message for each empty field, in place of one line for both.
    const problems: Record<string, string> = {};
    if (!secrets.email.trim()) {
      problems.email = 'frameleaf_setup_error_email';
    }
    if (!secrets.password.trim()) {
      problems.password = 'frameleaf_auth_error_password_required';
    }
    return { ok: Object.keys(problems).length === 0, errors: problems };
  };

  const loadServerData = async () => {
    serverLoading = true;
    // A resumed setup that had a Desktop: its name for the later steps, or back to waiting if it is gone.
    // Not behind the hardware benchmark below, which can take seconds.
    if (setup.choices.desktop === 'connected') {
      void checkDesktop();
    }
    // The welcome figures land on their own: the hardware check runs a live benchmark, which right
    // after an import can take seconds, and the figures must not sit behind it.
    const libraryRequest = (async () => {
      try {
        const value = setup.flow === 'existing' ? await getFrameleafSetupLibrary() : null;
        // Counted up only while the intro is still arriving; once it has settled the totals show at once.
        countLibrary = !introReady;
        library = value ?? null;
      } catch {
        library = null;
      }
    })();
    // The storage check is a quick disk probe; it must not wait for the hardware benchmark either.
    const storageRequest = (async () => {
      try {
        storage = await getFrameleafSetupStorage();
      } catch {
        storage = null;
      }
    })();
    const [configResult, summary, hardwareResult, usersResult] = await Promise.allSettled([
      getConfig(),
      setup.flow === 'existing' ? getSummary({ allAccounts: true }) : Promise.resolve(null),
      getHardwareCheck(),
      setup.flow === 'existing' ? searchUsersAdmin({}) : Promise.resolve([]),
      storageRequest,
      libraryRequest,
    ]);
    config = configResult.status === 'fulfilled' ? configResult.value : null;
    if (summary.status === 'fulfilled' && summary.value) {
      const queues = summary.value.queues;
      health = { missing: queues.missing, damaged: queues.damagedConfirmed + queues.damagedSuspected };
    } else {
      health = null;
    }
    hardware = hardwareResult.status === 'fulfilled' ? hardwareResult.value : null;
    users = usersResult.status === 'fulfilled' ? usersResult.value : [];
    // A2: the tier starts from what the hardware runs well (a new server) or from the models the
    // library already uses (an existing one), unless the administrator already took that decision.
    setup = settleLoadedTier(setup, { hardware, currentModel: config?.machineLearning.clip.modelName });
    serverLoading = false;
  };

  /**
   * FL-2378: whether a Frameleaf Desktop is signed in to this server. On the Desktop step a computer
   * that checked in within the last few minutes connects it. A connected one stays connected while it
   * is still enrolled (it may be asleep); once it is removed the step waits again.
   */
  let desktopCheck = 0;
  const checkDesktop = async () => {
    // Only the newest check counts: a slow, older answer must not undo what a newer one found.
    const check = ++desktopCheck;
    let enrolled: WorkerDesktopHelperDto[];
    try {
      const inventory = await getWorkerInventory();
      enrolled = (inventory.desktopHelpers ?? []).filter((helper) => !passedOver.has(helper.id));
    } catch {
      // not answered: the next check tries again
      return;
    }
    if (check !== desktopCheck) {
      return;
    }
    const found = signedInDesktop(enrolled, Date.now());
    if (setup.choices.desktop === 'connected') {
      computer = found ?? enrolled.find((helper) => helper.id === computer?.id) ?? enrolled[0] ?? null;
      if (!computer) {
        setup = setDesktop(setup, 'waiting');
      }
    } else if (found && current.id === 'desktop') {
      // The waiting page says it moves on by itself. Someone already choosing how to go on without
      // Desktop stays on the step and sees the computer that signed in.
      const waiting = setup.choices.desktop === 'waiting';
      computer = found;
      setup = setDesktop(setup, 'connected');
      if (waiting) {
        void next();
      }
    }
  };
  const anotherComputer = () => {
    desktopCheck++;
    if (computer) {
      passedOver.add(computer.id);
    }
    computer = null;
    setup = setDesktop(setup, 'waiting');
  };

  onMount(() => {
    const browserPasskey = passkeysInThisBrowser().ok;
    passkeyAvailable = browserPasskey;
    if (!browserPasskey && setup.flow === 'new' && !choices.accountCreated && choices.adminSecurity === 'passkey') {
      choose({ adminSecurity: defaultAdminSecurity(false) });
    }
    if (signedIn) {
      void loadServerData();
    }
    // A language picked earlier in setup follows the person to this browser, so the picker, the
    // screen and what is saved at the end are the same language.
    if (choices.language && choices.language !== languageCodeFor($lang)) {
      void chooseLanguage(choices.language);
    }
  });

  onDestroy(() => {
    WebAuthnAbortService.cancelCeremony();
  });

  // Saved after every change: here always, on the server once an administrator is signed in.
  $effect(() => {
    const snapshot = $state.snapshot(setup) as SetupState;
    saveLocalSetup(snapshot);
    if (!signedIn || snapshot.completed) {
      return;
    }
    const saveTimer = setTimeout(() => {
      updateFrameleafSetup({
        frameleafSetupUpdateDto: {
          flow: snapshot.flow === 'new' ? FrameleafSetupFlow.New : FrameleafSetupFlow.Existing,
          progress: toProgress(snapshot),
        },
      }).catch(() => {
        // this browser's copy still resumes; the next change tries again
      });
    }, 300);
    return () => clearTimeout(saveTimer);
  });

  let firstStep = true;
  // A derived number, not `setup.step`: every keystroke replaces `setup`, which would re-run this
  // effect and pull focus to the heading mid-typing.
  const stepIndex = $derived(setup.step);
  $effect(() => {
    void stepIndex;
    errors = {};
    formError = '';
    if (firstStep) {
      firstStep = false;
      return;
    }
    if (current.id !== 'admin-sign-in') {
      void tick().then(() => heading?.focus({ preventScroll: true }));
    }
  });

  // The Desktop step moves on by itself: it asks the server every few seconds while it is on screen.
  const onDesktopStep = $derived(current.id === 'desktop');
  $effect(() => {
    if (!onDesktopStep || !signedIn) {
      return;
    }
    void checkDesktop();
    const timer = setInterval(() => void checkDesktop(), DESKTOP_POLL_MS);
    return () => clearInterval(timer);
  });

  // FL-2382: household accounts created on Ready and their single-use setup links (in memory only).
  type HouseholdLinkState = {
    status: 'creating' | 'ready' | 'error';
    userId?: string;
    link?: string;
    error?: string;
    copied?: boolean;
  };
  let householdLinks = $state<Record<string, HouseholdLinkState>>({});
  const invites = $derived(setup.flow === 'new' ? householdInvites(setup) : []);
  const householdEmpty = $derived(
    setup.choices.household.every((person) => !person.name.trim() && !person.email.trim()),
  );
  const normalizeEmail = (email: string) => email.trim().toLowerCase();

  let provisioningHousehold = false;
  const provisionHouseholdPerson = async (
    person: { name: string; email: string },
    existingByEmail: Map<string, string>,
  ) => {
    const key = normalizeEmail(person.email);
    const currentEntry = householdLinks[key];
    if (
      currentEntry?.status === 'creating' ||
      (currentEntry?.status === 'ready' && (currentEntry.link || currentEntry.userId))
    ) {
      return;
    }
    const existingId = existingByEmail.get(key);
    if (existingId) {
      householdLinks[key] = { status: 'ready', userId: existingId };
      return;
    }
    householdLinks[key] = { status: 'creating' };
    try {
      const created = await createUserAdmin({
        userAdminCreateDto: {
          name: person.name.trim(),
          email: person.email.trim(),
          password: '',
          returnPasswordLink: true,
        },
      });
      householdLinks[key] = {
        status: 'ready',
        userId: created.id,
        link: created.passwordLink,
      };
      if (users.every((entry) => entry.id !== created.id)) {
        users = [...users, created];
      }
    } catch (error) {
      householdLinks[key] = {
        status: 'error',
        error: getServerErrorMessage(error) || $t('frameleaf_setup_error_generic'),
      };
    }
  };

  const provisionHouseholdInvites = async () => {
    if (provisioningHousehold || !signedIn || setup.flow !== 'new' || invites.length === 0) {
      return;
    }
    provisioningHousehold = true;
    try {
      let existingUsers = users;
      if (existingUsers.length === 0) {
        try {
          existingUsers = await searchUsersAdmin({});
          users = existingUsers;
        } catch {
          existingUsers = [];
        }
      }
      const existingByEmail = new Map(
        existingUsers.filter((entry) => entry.email).map((entry) => [normalizeEmail(entry.email), entry.id] as const),
      );
      for (const person of invites) {
        await provisionHouseholdPerson(person, existingByEmail);
      }
    } finally {
      provisioningHousehold = false;
    }
  };

  const copySetupLink = async (person: { name: string; email: string }) => {
    const key = normalizeEmail(person.email);
    let entry = householdLinks[key];
    if (!entry || entry.status === 'error') {
      await provisionHouseholdInvites();
      entry = householdLinks[key];
    }
    if (!entry || entry.status !== 'ready') {
      return;
    }
    let link = entry.link;
    if (!link && entry.userId) {
      householdLinks[key] = { ...entry, status: 'creating', error: undefined };
      try {
        const created = await createUserSetupLinkAdmin({ id: entry.userId });
        link = created.link;
        householdLinks[key] = { status: 'ready', userId: entry.userId, link };
      } catch (error) {
        householdLinks[key] = {
          status: 'error',
          userId: entry.userId,
          error: getServerErrorMessage(error) || $t('frameleaf_setup_error_generic'),
        };
        return;
      }
    }
    if (!link) {
      return;
    }
    const fullUrl = resolveSetupLink(link);
    try {
      await writeToClipboard(fullUrl);
      householdLinks[key] = { ...householdLinks[key], copied: true, error: undefined };
      setTimeout(() => {
        if (householdLinks[key]?.copied) {
          householdLinks[key] = { ...householdLinks[key], copied: false };
        }
      }, 2500);
    } catch {
      householdLinks[key] = {
        ...householdLinks[key],
        copied: false,
        error: $t('frameleaf_setup_invites_copy_failed'),
      };
    }
  };

  // FL-2382: create household accounts and prepare setup links once setup reaches Ready.
  const onReadyStep = $derived(current.id === 'ready');
  $effect(() => {
    if (onReadyStep && signedIn && setup.flow === 'new' && invites.length > 0) {
      void provisionHouseholdInvites();
    }
  });

  // "We found a backup" appears only when the Cloud reports one (FL-145 wires the discovery).
  $effect(() => {
    if (linked && setup.flow === 'new') {
      void findCloudBackup().then((found) => (backup = found));
    } else {
      backup = null;
    }
  });

  const choose = (patch: Partial<SetupChoices>) => {
    setup = { ...setup, choices: { ...setup.choices, ...patch } };
  };
  /**
   * FL-196: setup has its own summary of what linking unlocks, so the linked-server tour is never
   * offered to the administrator who linked here. Recorded as soon as the link lands (when signed
   * in) and again when setup finishes, which covers a server linked before the administrator existed.
   */
  const coverCloudTour = async () => {
    try {
      await markCloudTourSeen({ cloudTourSeenDto: { ending: CloudTourEnding.Setup } });
    } catch {
      // not recorded: the tour may be offered once in Settings, which is harmless
    }
  };
  const link = (value: boolean) => {
    setup = setLinked(setup, value);
    if (value && signedIn) {
      void coverCloudTour();
    }
  };

  const translateErrors = (raw: Record<string, string>) =>
    Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, $t(value as never)]));

  const move = (target: number) => {
    direction = target >= setup.step ? 1 : -1;
    setup = goToStep(setup, target, context);
  };

  const chooseAdminSecurity = (adminSecurity: AdminSecurityChoice) => {
    if (adminSecurity === 'passkey' && !passkeyAvailable) {
      return;
    }
    securityError = '';
    choose({ adminSecurity });
  };

  /**
   * FL-2381: creates and signs in the local administrator without leaving the account step yet,
   * so passkey registration or authenticator setup can run against the authenticated endpoints.
   * Keeps the password only in memory until the second step completes or the step advances.
   */
  const ensureAdminAccount = async (saveNow = true): Promise<boolean> => {
    if (choices.accountCreated) {
      return true;
    }
    const check = validateStep(setup, 'account', context);
    if (!check.ok) {
      errors = translateErrors(check.errors);
      if (look.isV2) {
        void pointToProblem();
      } else {
        void tick().then(focusFirstInvalid);
      }
      return false;
    }
    errors = {};
    formError = '';
    const email = choices.adminEmail.trim();
    busyWith = 'account';
    // The new account keeps the look setup is in: changing it half way would redraw the page.
    chosenLook = { design: look.isV2 ? LookDesign.V2 : LookDesign.Classic, view: look.view };
    void look.set(chosenLook);
    await signUpAdmin({
      signUpDto: {
        email,
        password: secrets.password,
        name: choices.adminName.trim(),
      },
    });
    await login({ loginCredentialDto: { email, password: secrets.password } });
    const withAccount: SetupState = { ...setup, choices: { ...setup.choices, accountCreated: true } };
    signedIn = true;
    accountSessionPending = true;
    setup = withAccount;
    saveLocalSetup(withAccount);
    if (saveNow) {
      try {
        await updateFrameleafSetup({
          frameleafSetupUpdateDto: { flow: FrameleafSetupFlow.New, progress: toProgress(withAccount) },
        });
      } catch {
        // the server also reads one account with nothing uploaded as a new server
      }
    }
    return true;
  };

  /** Advances past the new-server account step, clearing transient secrets and syncing app state. */
  const finalizeAccountStep = async () => {
    secrets.password = '';
    secrets.confirm = '';
    totpSetup = null;
    totpCode = '';
    recoveryCodes = [];
    securityError = '';
    // The administrator exists, so this step is passed. Save the step after it before loading the
    // session: signing in re-verifies the session and redraws the page (SessionPrivacyGuard), and
    // setup then resumes from the saved copy at the Frameleaf account step, not at the form.
    const created = goToStep(
      { ...setup, choices: { ...setup.choices, accountCreated: true } },
      setup.step + 1,
      context,
    );
    saveLocalSetup(created);
    signedIn = true;
    direction = 1;
    setup = created;
    // Record the new-server flow now, not on the debounced save: a reload before that save would
    // otherwise resume this server as an existing library.
    try {
      await updateFrameleafSetup({
        frameleafSetupUpdateDto: { flow: FrameleafSetupFlow.New, progress: toProgress(created) },
      });
    } catch {
      // the server also reads one account with nothing uploaded as a new server
    }
    if (accountSessionPending) {
      accountSessionPending = false;
      // The server config first: the redrawn page reads it to send this administrator on to setup.
      await serverConfigManager.loadServerConfig();
      await authManager.load();
      if (chosenLook) {
        void look.set(chosenLook);
      }
      await loadServerData();
    }
  };

  /** FL-2381: registers a passkey on the newly created admin account via `/auth/passkeys/register/*`. */
  const addAdminPasskey = async (advanceOnSuccess = false) => {
    if (securityBusy || passkeyAdded) {
      return;
    }
    securityBusy = true;
    securityError = '';
    try {
      if (!(await ensureAdminAccount())) {
        return;
      }
      const answer = await getPasskeyRegistrationOptions({
        passkeyRegistrationOptionsDto: secrets.password ? { password: secrets.password } : {},
      });
      if (!answer.passkeysAvailable || !answer.options) {
        securityError = $t('frameleaf_setup_security_passkey_unavailable');
        return;
      }
      let credential;
      try {
        credential = await startRegistration({
          optionsJSON: answer.options as unknown as PublicKeyCredentialCreationOptionsJSON,
        });
      } catch (error) {
        const problem = ceremonyProblem(error);
        if (problem === 'exists') {
          passkeyAdded = true;
          secrets.password = '';
          secrets.confirm = '';
          if (advanceOnSuccess) {
            await finalizeAccountStep();
          }
          return;
        }
        securityError =
          problem === 'cancelled'
            ? $t('frameleaf_setup_security_passkey_required')
            : $t('frameleaf_passkey_add_failed');
        return;
      }
      await registerPasskey({ passkeyRegisterDto: { credential: credential as PasskeyCredentialDto } });
      passkeyAdded = true;
      secrets.password = '';
      secrets.confirm = '';
      if (advanceOnSuccess) {
        await finalizeAccountStep();
      }
    } catch (error) {
      securityError = getServerErrorMessage(error) || $t('frameleaf_passkey_add_failed');
    } finally {
      securityBusy = false;
      busyWith = '';
    }
  };

  /** FL-2381: starts authenticator app setup via `/auth/two-factor/setup` to obtain the real QR URI. */
  const startAdminAuthenticator = async () => {
    if (securityBusy || authenticatorAdded || totpSetup) {
      return;
    }
    securityBusy = true;
    securityError = '';
    try {
      if (!(await ensureAdminAccount())) {
        return;
      }
      totpSetup = await setupTwoFactor({ twoFactorPasswordDto: { password: secrets.password } });
    } catch (error) {
      const refusal = twoStepRefusal(error);
      securityError =
        refusal?.kind === 'locked'
          ? $t('frameleaf_two_step_wait', { values: { minutes: refusal.minutes } })
          : getServerErrorMessage(error) || $t('frameleaf_two_step_failed');
    } finally {
      securityBusy = false;
      busyWith = '';
    }
  };

  /** FL-2381: verifies the 6-digit authenticator code via `/auth/two-factor/enable` and stores recovery codes in memory. */
  const verifyAdminAuthenticator = async () => {
    if (securityBusy || authenticatorAdded) {
      return;
    }
    const clean = totpCode.trim();
    if (!/^\d{6}$/.test(clean)) {
      securityError = $t('frameleaf_setup_security_code_required');
      return;
    }
    securityBusy = true;
    securityError = '';
    try {
      const result = await enableTwoFactor({ twoFactorCodeDto: { code: clean } });
      recoveryCodes = result.recoveryCodes;
      authenticatorAdded = true;
      totpSetup = null;
      totpCode = '';
      secrets.password = '';
      secrets.confirm = '';
    } catch (error) {
      const refusal = twoStepRefusal(error);
      securityError =
        refusal?.kind === 'wrong'
          ? $t('frameleaf_two_step_confirm_wrong')
          : refusal?.kind === 'locked'
            ? $t('frameleaf_two_step_wait', { values: { minutes: refusal.minutes } })
            : getServerErrorMessage(error) || $t('frameleaf_two_step_failed');
      totpCode = '';
    } finally {
      securityBusy = false;
    }
  };

  const downloadAdminRecoveryCodes = () => {
    if (recoveryCodes.length === 0) {
      return;
    }
    downloadRecoveryCodes(
      recoveryCodesText(recoveryCodes, {
        email: choices.adminEmail.trim(),
        server: appOrigin(),
        heading: $t('frameleaf_two_step_file_heading'),
        note: $t('frameleaf_two_step_file_note'),
      }),
    );
  };

  /**
   * The side effects a step needs before it can be left: creating or signing in the admin. Returns
   * whether the caller still moves on (false when this already moved, or left setup).
   */
  const leaveStep = async () => {
    if (current.id === 'admin-sign-in' && !signedIn) {
      busyWith = 'sign-in';
      const user = await login({ loginCredentialDto: { email: secrets.email.trim(), password: secrets.password } });
      secrets.password = '';
      if (!user.isAdmin) {
        // Other accounts aren't part of setup: they go on to the library as usual.
        await goto(user.isOnboarded ? Route.photos() : Route.onboarding(), { invalidateAll: true });
        return false;
      }
      await authManager.load();
      signedIn = true;
      choose({ signedIn: true });
      await loadServerData();
    }
    // FL-708 + FL-2381: a new server always creates its local administrator here, then adds the chosen second step.
    if (current.id === 'account' && setup.flow === 'new' && (!choices.accountCreated || accountSessionPending)) {
      if (!choices.accountCreated) {
        if (choices.adminSecurity === 'passkey') {
          await addAdminPasskey(true);
          return false;
        }
        if (choices.adminSecurity === 'authenticator') {
          await startAdminAuthenticator();
          return false;
        }
        if (!(await ensureAdminAccount(false))) {
          return false;
        }
        await finalizeAccountStep();
        return false;
      }
      if (choices.adminSecurity === 'passkey' && !passkeyAdded) {
        securityError = $t('frameleaf_setup_security_passkey_required');
        return false;
      }
      if (choices.adminSecurity === 'authenticator' && !authenticatorAdded) {
        if (!totpSetup) {
          await startAdminAuthenticator();
        } else if (/^\d{6}$/.test(totpCode.trim())) {
          await verifyAdminAuthenticator();
        } else {
          securityError = $t('frameleaf_setup_security_code_required');
        }
        return false;
      }
      await finalizeAccountStep();
      return false;
    }
    return true;
  };

  const go = async (target: number) => {
    if (busy) {
      return;
    }
    if (target > setup.step) {
      const check = checkStep();
      if (!check.ok) {
        errors = translateErrors(check.errors);
        if (look.isV2) {
          void pointToProblem();
          return;
        }
        // One announcement (the summary), and focus on the first field that needs attention.
        void tick().then(focusFirstInvalid);
        return;
      }
      if (look.isV2) {
        errors = {};
        formError = '';
      }
      busy = true;
      try {
        if (!(await leaveStep())) {
          return;
        }
      } catch (error) {
        formError = getServerErrorMessage(error) || $t('frameleaf_setup_error_generic');
        if (look.isV2) {
          void pointTo(current.id === 'admin-sign-in' ? '#frs-gate-password' : '.frs-body > .auth-error');
        }
        return;
      } finally {
        busy = false;
        busyWith = '';
      }
    }
    move(target);
  };
  const next = () => go(setup.step + 1);

  /** Undoes the hand-off fade when setup is still on screen after it (a failed or returned navigation). */
  const showStage = () => {
    if (!stage?.isConnected || typeof stage.getAnimations !== 'function') {
      return;
    }
    for (const animation of stage.getAnimations({ subtree: true })) {
      animation.cancel();
    }
  };

  const finish = async () => {
    if (busy) {
      return;
    }
    // A required step can go stale (storage became read-only, account unlinked): go back to it.
    const invalid = firstInvalidStep(setup, Infinity, context);
    if (invalid >= 0) {
      direction = -1;
      setup = { ...setup, step: invalid };
      errors = translateErrors(validateStep(setup, steps[invalid].id, context).errors);
      if (look.isV2) {
        // after the step's own move of the focus to its heading
        void tick().then(pointToProblem);
      }
      return;
    }
    busy = true;
    formError = '';
    choicesSaved = false;
    finishPhase = 'saving';
    try {
      const current = await getConfig();
      // Checked against the model the server has now: the library's model changes only for a tier the
      // administrator chose. An unchosen tier that is no longer the default, or "keep" of a model other
      // than the one it named, goes back to the tier step to confirm it.
      const confirm = settleFinishTier(
        setup,
        { hardware, currentModel: current.machineLearning.clip.modelName },
        config?.machineLearning.clip.modelName,
      );
      if (confirm) {
        direction = -1;
        config = current;
        setup = confirm;
        finishPhase = '';
        return;
      }
      // Saved here, not through the settings service: a failed save must stop setup on this step
      // with the error in view (the service only toasts), and no "Settings saved" toast belongs in
      // the hand-off. Credentials are emptied for the save exactly as the service does.
      const saved = await updateConfig({ adminConfigDto: forConfigSave(applySetupChoices(current, setup)) });
      if (saved) {
        eventManager.emit('SystemConfigUpdate', saved);
      }
      // FL-2379: saved before anything is queued, so the first scan never starts on this server.
      const affinity = desktopScanAffinity(choices);
      if (affinity) {
        await setDesktopAffinity({ desktopAffinityUpdateDto: { workloads: affinity } });
      }
      choicesSaved = true;
      finishPhase = 'starting';
      if (needsReindex(current, setup)) {
        await runQueueCommandLegacy({
          name: QueueName.SmartSearch,
          queueCommandDto: { command: QueueCommand.Start, force: true },
        });
      }
      // Only a language picked in setup is saved for the account's notifications and emails. An
      // untouched picker leaves whatever the account already has.
      if (choices.language) {
        await saveNotificationLanguage(choices.language);
      }
      // FL-2382: ensure every invited household member has an account before setup completes.
      if (setup.flow === 'new' && invites.length > 0) {
        await provisionHouseholdInvites();
      }
      await finishFrameleafSetup();
      if (linked) {
        await coverCloudTour();
      }
      await setUserOnboarding({ onboardingDto: { isOnboarded: true } });
      setup = { ...setup, completed: true };
      clearLocalSetup();
      finishPhase = 'opening';
      await serverConfigManager.loadServerConfig();
      // The hand-off: the stage fades with the logo growing a touch, then the app crossfades the
      // library in. The theme changes behind the always-dark stage, so the flip is never seen.
      await stageOut(stage, stage?.querySelector('.frs-rail-logo, .su2-logo'));
      themeManager.setPreference(
        themeAfterSetup(choices.theme) === 'light' ? ThemePreference.Light : ThemePreference.Dark,
      );
      await goto(choices.restore === 'restore' && linked ? commandCenterUrl('backups', 'cloud') : Route.photos(), {
        invalidateAll: true,
      });
      // Still here (the navigation was turned back): never leave the faded stage on screen.
      showStage();
    } catch (error) {
      showStage();
      formError = getServerErrorMessage(error) || $t('frameleaf_setup_error_generic');
      if (look.isV2) {
        void pointTo('.frs-body > .auth-error');
      }
      finishPhase = '';
      choicesSaved = false;
    } finally {
      busy = false;
    }
  };

  /** The picker shows the language on screen: a browser's own language until one is picked here. */
  const shownLanguage = $derived(languageCodeFor($lang) ?? (choices.language || 'en'));
  const chooseLanguage = async (value: string) => {
    choose({ language: value });
    $lang = value;
    await setLanguage(value);
  };

  const onkeydown = (event: KeyboardEvent) => {
    if (event.altKey && event.key === 'ArrowLeft') {
      void go(setup.step - 1);
    }
  };

  // ------------------------------------------------------------- derived copy
  const currentTemplate = $derived(config?.storageTemplate.template ?? '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}');
  const storageLabel = $derived(authManager.authenticated ? authManager.user.storageLabel || 'admin' : 'admin');
  const examplePath = (layout: string) =>
    renderStorageTemplate(layoutPattern(layout, currentTemplate), storageLabel).path;
  const preset = $derived(layoutPresets.find((entry) => entry.id === choices.layout) ?? layoutPresets[0]);
  const pathParts = $derived(examplePath(choices.layout).split('/'));
  const tier = $derived(modelTiers.find((entry) => entry.id === choices.model) ?? modelTiers[1]);
  /** An existing library on a search model outside the tiers can keep it: no model change, no re-index. */
  const currentModelName = $derived(config?.machineLearning.clip.modelName ?? '');
  const keepModel = $derived(choices.model === KEEP_MODEL);
  const offerKeepModel = $derived(keepsUnlistedModel(setup.flow, currentModelName) || keepModel);
  const keepModelTitle = $derived(
    $t('frameleaf_setup_tier_keep', { values: { model: readableModelName(currentModelName) } }),
  );
  /** The tier this hardware is recommended (A2); shown as such on the tier step whatever is chosen. */
  const recommendedTierId = $derived(recommendedTier(hardware));
  const gpu = $derived(!!hardware && hardware.ml.backend !== HardwareBackend.Cpu && hardware.ml.reachable);
  const embeddingMs = $derived(serverEmbeddingMs(hardware));
  const serverMeasured = $derived(embeddingMs !== null);
  const perHour = $derived(itemsPerHour(gpu, embeddingMs));
  const serverSpecs = $derived(serverHardwareSummary(hardware?.server));
  const existing = $derived(setup.flow === 'existing');
  const items = $derived(library?.items ?? 0);
  /** Whether the file records were read: never show "0 of 0 healthy" for a check that has no data. */
  const libraryCheck = $derived(serverLoading ? 'loading' : library && health ? 'known' : 'unknown');
  /** The administrator form is on screen: Continue submits it, so Enter in any field works too. */
  const accountForm = $derived(current.id === 'account' && !existing && !choices.accountCreated);
  /** P6: a form step narrows the whole column, so the fields, buttons and note line up. */
  const formWidth = $derived((current.id === 'account' && !existing) || current.id === 'frameleaf-account');
  /** Item 2: the step counter counts the rail's chapters, not the steps inside them. */
  const counter = $derived(chapterCount(current.chapter));
  const fieldErrors = $derived(['name', 'email', 'password', 'confirm'].filter((field) => errors[field]).length);
  const options = $derived(processingOptions(setup));
  // FL-2378 / FL-2380: the first scan here and on a computer with a GPU, and which of the two is doing it.
  const onDesktop = $derived(choices.processing === 'desktop');
  const desktopPerHour = $derived(computer?.perHour ?? null);
  const desktopMeasured = $derived(typeof desktopPerHour === 'number' && desktopPerHour > 0);
  const serverHours = $derived(reindexHours(items, choices.model, perHour));
  const desktopHours = $derived(reindexHours(items, choices.model, desktopPerHour ?? DESKTOP_ITEMS_PER_HOUR));
  const hours = $derived(onDesktop ? desktopHours : serverHours);
  const activeMeasured = $derived(onDesktop ? desktopMeasured : serverMeasured);
  const comparison = $derived(
    scanComparison(setup.flow, {
      items,
      serverPerHour: perHour,
      serverTier: recommendedTierId,
      serverMeasured,
      desktopPerHour,
    }),
  );
  const computerName = $derived(computer?.name ?? $t('frameleaf_setup_desktop_title'));
  const computerGpu = $derived(computer?.hardwareProfile?.gpus?.[0]?.name ?? '');
  // FL-544: the Frameleaf Cloud card on Protection names the price, from the bundled prices
  let cloudBundle = $state('');
  let getCloud = $state(false);
  $effect(() => {
    if (!linked || cloudBundle) {
      return;
    }
    const load = async () => {
      try {
        const products = await getLicenseProducts();
        const price = (id: string) => products.products.find((product) => product.id === id)?.priceUsd ?? 0;
        cloudBundle = $t('frameleaf_gc_price_year', {
          values: {
            once: formatUsd(price('supporter-server')),
            renew: formatUsd(cloudPlanPrice(price('cloud-annual'), products.licensedDiscount)),
          },
        });
      } catch {
        cloudBundle = '';
      }
    };
    void load();
  });
  const formatCount = (value: number) => formatNumber(Math.round(value), $locale);
  /** Originals in the unit that fits: an imported library of a few hundred MB never reads as "0.0 TB". */
  const formatSize = (bytes: number) => getByteUnitString(bytes, $locale);
  const hardwareName = (entry: HardwareCheckResponseDto['ml'] | undefined) =>
    entry ? [entry.vendor, entry.model].filter(Boolean).join(' ') || entry.backend.toUpperCase() : '';

  const summaryRows = $derived.by(() => {
    const where =
      choices.processing === 'desktop'
        ? computerName
        : choices.processing === 'cloud'
          ? $t('frameleaf_setup_summary_where_cloud')
          : choices.processing === 'later'
            ? $t('frameleaf_setup_summary_where_later')
            : holdsScan(choices)
              ? $t('frameleaf_setup_summary_where_hold')
              : $t('frameleaf_setup_summary_where_local');
    const accountBase = linked
      ? $t('frameleaf_setup_summary_linked')
      : existing
        ? $t('frameleaf_setup_summary_local_kept')
        : $t('frameleaf_setup_summary_local');
    const accountSecurity =
      !existing && choices.adminSecurity !== 'later'
        ? choices.adminSecurity === 'passkey'
          ? $t('frameleaf_setup_summary_passkey')
          : $t('frameleaf_setup_summary_authenticator')
        : '';
    const rows: [string, string][] = [
      [$t('frameleaf_setup_chapter_account'), [accountBase, accountSecurity].filter(Boolean).join(' · ')],
      ...(invites.length > 0
        ? [
            [
              $t('frameleaf_setup_summary_household'),
              $t('frameleaf_setup_summary_household_invited', { values: { count: invites.length } }),
            ] as [string, string],
          ]
        : []),
      // Item 5: the room left and the folder layout in words, not a sample file path.
      [
        $t('frameleaf_setup_chapter_library'),
        [
          storage?.writable &&
            $t('frameleaf_setup_summary_free', { values: { free: formatSize(Math.max(0, storage.freeBytes)) } }),
          choices.layout === KEEP_LAYOUT ? $t('frameleaf_setup_summary_layout_current') : $t(preset.short),
        ]
          .filter(Boolean)
          .join(' · '),
      ],
      [
        $t('frameleaf_setup_processing_title'),
        keepModel
          ? `${keepModelTitle} · ${where}`
          : $t('frameleaf_setup_summary_processing', { values: { tier: $t(tier.label), where } }),
      ],
      [
        $t('frameleaf_setup_summary_database_backups'),
        choices.nightlyBackup ? $t('frameleaf_setup_summary_nightly') : $t('frameleaf_setup_summary_off'),
      ],
      // Item 5: every privacy switch says on or off.
      [
        $t('frameleaf_setup_privacy_title'),
        [
          choices.updates ? $t('frameleaf_setup_summary_updates_on') : $t('frameleaf_setup_summary_updates_off'),
          choices.map ? $t('frameleaf_setup_summary_map_on') : $t('frameleaf_setup_summary_map_off'),
        ].join(' · '),
      ],
    ];
    return rows;
  });

  const jobs = $derived.by(() => {
    const held = holdsScan(choices);
    if (!existing) {
      return [
        {
          id: 'index',
          label: $t('frameleaf_setup_job_index'),
          detail: held
            ? $t('frameleaf_setup_job_hold_detail')
            : onDesktop
              ? $t('frameleaf_setup_job_index_detail_desktop', { values: { name: computerName } })
              : $t('frameleaf_setup_job_index_detail'),
        },
      ];
    }
    if (choices.processing === 'later') {
      return [];
    }
    const health = {
      id: 'health',
      label: $t('frameleaf_setup_job_health'),
      detail: $t('frameleaf_setup_job_health_detail'),
    };
    // keeping the current model re-indexes nothing
    if (keepModel) {
      return [health];
    }
    return [
      {
        id: 'reindex',
        label: $t('frameleaf_setup_job_reindex', { values: { count: formatCount(items) } }),
        detail: held
          ? $t('frameleaf_setup_job_hold_detail')
          : onDesktop
            ? $t('frameleaf_setup_job_reindex_detail_desktop', { values: { name: computerName, hours } })
            : $t('frameleaf_setup_job_reindex_detail', { values: { hours } }),
      },
      health,
    ];
  });

  const headingText = $derived(
    current.id === 'account' && !existing
      ? $t('frameleaf_setup_account_create_title')
      : current.id === 'frameleaf-account'
        ? linked
          ? $t('frameleaf_setup_frameleaf_account_yours')
          : $t('frameleaf_setup_frameleaf_account_add')
        : current.id === 'desktop'
          ? $t('frameleaf_setup_desktop_heading')
          : $t(current.title),
  );
  const people = $derived(users.filter((user) => user.id !== (authManager.authenticated ? authManager.user.id : '')));
</script>

{#snippet languagePicker()}
  <label class="frs-language">
    <Icon icon={mdiTranslate} size="16" aria-hidden={true} />
    <span class="sr-only">{$t('language')}</span>
    <select value={shownLanguage} disabled={busy} onchange={(event) => void chooseLanguage(event.currentTarget.value)}>
      {#each languageChoices(shownLanguage) as entry (entry.code)}
        <option value={convertBCP47(entry.code)}>{entry.name}</option>
      {/each}
    </select>
  </label>
{/snippet}

{#snippet welcomeCorner()}
  {#if signedIn}<a class="auth-link" href={Route.logout()}>{$t('frameleaf_setup_sign_out')}</a>{/if}
  {@render languagePicker()}
{/snippet}

{#snippet continueLabel()}
  {#if busy}
    <Icon icon={mdiLoading} size={ICON_SIZE.md} class="frs-spin" aria-hidden={true} />
    <span role="status">
      {busyWith === 'account'
        ? $t('frameleaf_setup_creating_account')
        : busyWith === 'sign-in'
          ? $t('frameleaf_setup_signing_in')
          : $t('frameleaf_setup_working')}
    </span>
  {:else}
    <!-- Item 3: always "Continue"; "Recommended" stays a badge on the choice. -->
    {$t('continue')}
    <Icon icon={mdiArrowRight} size="16" aria-hidden={true} />
  {/if}
{/snippet}

<!-- The welcome line, a sentence to a row (first-run-setup.css `.frs-tagline > span`). -->
{#snippet tagline(text: string)}
  {#each sentences(text) as sentence, index (index)}{index > 0 ? ' ' : ''}<span>{sentence}</span>{/each}
{/snippet}

{#snippet stat(
  icon: string,
  value: number | undefined,
  label: string,
  delay: number,
  format?: (value: number) => string,
)}
  <div class="frs-stat">
    <Icon {icon} size="20" aria-hidden={true} />
    <strong>
      {#if value !== undefined && countLibrary}
        <CountUp {value} {format} {delay} />
      {:else if value !== undefined}
        <span class="fl-tabular">{(format ?? formatCount)(value)}</span>
      {:else if serverLoading}
        <span class="frs-skeleton" aria-hidden="true"></span>
      {:else}
        <span aria-label={$t('frameleaf_setup_health_not_checked')}>—</span>
      {/if}
    </strong>
    <span>{label}</span>
  </div>
{/snippet}

{#snippet layoutChoices(withKeep: boolean)}
  <div class="frs-radios" role="radiogroup" aria-label={$t('frameleaf_setup_layout_label')}>
    {#if withKeep}
      <SetupRadio
        name="frs-layout"
        value={KEEP_LAYOUT}
        checked={choices.layout === KEEP_LAYOUT}
        onchange={(layout) => choose({ layout })}
        title={$t('frameleaf_setup_layout_keep')}
        detail={examplePath(KEEP_LAYOUT)}
        recommended
      />
    {/if}
    {#each layoutPresets as entry (entry.id)}
      <SetupRadio
        name="frs-layout"
        value={entry.id}
        checked={choices.layout === entry.id}
        onchange={(layout) => choose({ layout })}
        title={$t(entry.label)}
        detail={examplePath(entry.id)}
        recommended={!withKeep && entry.recommended}
      />
    {/each}
  </div>
{/snippet}

{#snippet facts(rows: [string, string][])}
  <dl class="frs-facts">
    {#each rows as [label, value] (label)}
      <div>
        <dt>{label}</dt>
        <dd>{value}</dd>
      </div>
    {/each}
  </dl>
{/snippet}

<section class="frameleaf auth-screen frs-root" data-theme={SETUP_THEME} data-flow={setup.flow}>
  {#if current.id === 'admin-sign-in'}
    <div class="frs frs-stage-screen" class:su2={two}>
      {#if two}<two.SetupTop corner={languagePicker} />{/if}
      <div class="frs-stage">
        <div class="frs-gate">
          {#if !two}<Brand surface="dark" size="small" arrive />{/if}
          <div class="frs-gate-note">
            <Icon icon={mdiDatabaseCheckOutline} size="20" aria-hidden={true} />
            <span>{$t('frameleaf_setup_gate_note')}</span>
          </div>
          <form
            class="auth-card frs-gate-card"
            novalidate
            onsubmit={(event) => {
              event.preventDefault();
              void next();
            }}
          >
            <div class="auth-heading">
              <h1 bind:this={heading} tabindex="-1">{$t('frameleaf_setup_gate_title')}</h1>
              <p>{$t('frameleaf_setup_gate_body')}</p>
            </div>
            {#if (errors.password && !look.isV2) || formError}
              <p class="auth-error" role="alert">
                <Icon icon={mdiAlertCircleOutline} size="16" /><span
                  >{(!look.isV2 && errors.password) || formError}</span
                >
              </p>
            {/if}
            <div class="auth-field">
              <label for="frs-gate-email">{$t('frameleaf_setup_gate_email')}</label>
              <input
                id="frs-gate-email"
                type="email"
                autocomplete="username"
                bind:value={secrets.email}
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? 'frs-gate-email-error' : undefined}
              />
              {#if errors.email}
                <span class="auth-field-problem" id="frs-gate-email-error" role="alert">{errors.email}</span>
              {/if}
            </div>
            <AuthPasswordField
              id="frs-gate-password"
              label={$t('frameleaf_auth_password')}
              autocomplete="current-password"
              bind:value={secrets.password}
              error={look.isV2 ? errors.password : undefined}
            />
            <button type="submit" class="button primary auth-submit" disabled={busy}>
              {#if busy}
                <Icon icon={mdiLoading} size={ICON_SIZE.md} class="frs-spin" aria-hidden={true} />
                {$t('frameleaf_setup_signing_in')}
              {:else}
                {$t('frameleaf_setup_gate_submit')}
              {/if}
            </button>
          </form>
        </div>
      </div>
      {#if two}<two.SetupPhoto chapter="welcome" />{/if}
    </div>
  {:else if current.id === 'welcome' && two}
    <div class="frs frs-stage-screen su2" data-flow={setup.flow} bind:this={stage}>
      <two.SetupTop corner={welcomeCorner} />
      <div class="frs-stage">
        <div class="su2-welcome">
          <h1 bind:this={heading} tabindex="-1">{$t('frameleaf_setup2_welcome')}</h1>
          {#if existing}
            <p><strong>{$t('frameleaf_setup_safe_title')}</strong> <span>{$t('frameleaf_setup_safe_note')}</span></p>
            <div class="frs-stats" role="group" aria-label={$t('frameleaf_setup_your_library')}>
              {@render stat(mdiImageMultipleOutline, library?.items, $t('frameleaf_setup_stat_items'), 0)}
              {@render stat(mdiAccountMultipleOutline, library?.people, $t('frameleaf_setup_stat_people'), 0)}
              {@render stat(mdiImageAlbum, library?.albums, $t('frameleaf_setup_stat_albums'), 0)}
              {@render stat(mdiHarddisk, library?.bytes, $t('frameleaf_setup_stat_originals'), 0, formatSize)}
            </div>
            <ul class="su2-new">
              {#each WHATS_NEW as [icon, title, body] (title)}
                <li>
                  <Icon {icon} size="22" aria-hidden={true} />
                  <div><strong>{$headingName($t(title))}</strong><span>{$t(body)}</span></div>
                </li>
              {/each}
            </ul>
          {:else}
            <p>{$t('frameleaf_setup2_welcome_body')}</p>
          {/if}
          <div class="su2-start">
            <button type="button" class="button primary" onclick={() => void next()}
              >{$t('frameleaf_setup_continue_setup')}</button
            >
            {#if !existing && !signedIn}<SetupRestoreBackup />{/if}
          </div>
        </div>
      </div>
      <two.SetupPhoto chapter="welcome" />
    </div>
  {:else if current.id === 'welcome'}
    <div class="frs frs-stage-screen" data-flow={setup.flow}>
      <div class="frs-stage">
        <div class="frs-stage-corner">
          {@render welcomeCorner()}
        </div>
        {#if !existing}
          <SetupLogoIntro onSettled={() => (introReady = true)}>
            <h1 class="frs-tagline" data-intro>{@render tagline($t('frameleaf_setup_tagline_new'))}</h1>
            <button
              type="button"
              class="button primary frs-continue"
              data-intro
              data-ready={introReady || undefined}
              inert={!introReady}
              onclick={() => void next()}
            >
              {$t('frameleaf_setup_continue_setup')}<Icon icon={mdiArrowRight} size="16" aria-hidden={true} />
            </button>
            {#if !signedIn}
              <!-- Item 1: the one welcome also holds "Restore from a backup" from the old first page. -->
              <div class="frs-welcome-more" data-intro data-ready={introReady || undefined} inert={!introReady}>
                <SetupRestoreBackup />
              </div>
            {/if}
          </SetupLogoIntro>
        {:else}
          <SetupLogoIntro onSettled={() => (introReady = true)}>
            <h1 class="frs-tagline" data-intro>
              {@render tagline($t('frameleaf_setup_tagline_existing'))}
            </h1>
            <div class="frs-safe" data-intro>
              <div class="frs-stats" aria-label={$t('frameleaf_setup_your_library')}>
                {@render stat(mdiImageMultipleOutline, library?.items, $t('frameleaf_setup_stat_items'), countDelay(0))}
                {@render stat(
                  mdiAccountMultipleOutline,
                  library?.people,
                  $t('frameleaf_setup_stat_people'),
                  countDelay(1),
                )}
                {@render stat(mdiImageAlbum, library?.albums, $t('frameleaf_setup_stat_albums'), countDelay(2))}
                {@render stat(
                  mdiHarddisk,
                  library?.bytes,
                  $t('frameleaf_setup_stat_originals'),
                  countDelay(3),
                  formatSize,
                )}
              </div>
              <p class="frs-safe-note">
                <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden={true} />{$t('frameleaf_setup_safe_note')}
              </p>
            </div>
            <div class="frs-whatsnew" data-intro>
              {#each WHATS_NEW as [icon, title, body] (title)}
                <article>
                  <Icon {icon} size="22" aria-hidden={true} />
                  <strong>{$t(title)}</strong>
                  <span>{$t(body)}</span>
                </article>
              {/each}
            </div>
            <button
              type="button"
              class="button primary frs-continue"
              data-intro
              data-ready={introReady || undefined}
              inert={!introReady}
              onclick={() => void next()}
            >
              {$t('frameleaf_setup_continue_setup')}<Icon icon={mdiArrowRight} size="16" aria-hidden={true} />
            </button>
          </SetupLogoIntro>
        {/if}
      </div>
    </div>
  {:else}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="frs frs-flow" class:su2={two} data-flow={setup.flow} {onkeydown} bind:this={stage}>
      {#if two}
        <two.SetupTop
          corner={languagePicker}
          way={{ steps, step: setup.step, reached: setup.reached, go: (step) => void go(step) }}
        />
      {:else}
        <aside class="frs-rail">
          <Logo variant="lockup" surface="dark" size="tiny" class="frs-rail-logo" />
          <nav aria-label={$t('frameleaf_setup_chapters')}>
            <ol style:--frs-progress={railProgress}>
              {#each setupChapters as chapter, position (chapter.id)}
                {@const first = steps.findIndex((entry) => entry.chapter === chapter.id)}
                {@const reachable = first >= 0 && first <= setup.reached}
                {@const status = position < chapterAt ? 'done' : position === chapterAt ? 'current' : 'todo'}
                <li data-status={status}>
                  <button
                    type="button"
                    aria-current={status === 'current' ? 'step' : undefined}
                    disabled={!reachable || status === 'current'}
                    onclick={() => void go(first)}
                  >
                    <span class="frs-rail-dot" aria-hidden="true">
                      {#if status === 'done'}<Icon icon={mdiCheck} size="13" />{:else}{position + 1}{/if}
                    </span>
                    <span>{$t(chapter.label)}</span>
                  </button>
                  {#if status === 'current'}
                    <ul>
                      {#each steps.filter((entry) => entry.chapter === chapter.id && entry.id !== 'welcome' && entry.id !== 'admin-sign-in') as entry (entry.id)}
                        <li aria-current={entry.id === current.id ? 'true' : undefined}>{$t(entry.title)}</li>
                      {/each}
                    </ul>
                  {/if}
                </li>
              {/each}
            </ol>
          </nav>
          {@render languagePicker()}
        </aside>
      {/if}
      <main class="frs-main" data-width={formWidth ? 'form' : undefined}>
        {#key current.id}
          <div class="frs-step" use:stepIn={direction}>
            <header class="frs-head">
              <span class="frs-eyebrow">
                {$t('frameleaf_setup_eyebrow', {
                  values: { chapter: $t(counter.chapter), step: counter.position, count: counter.count },
                })}
              </span>
              <h1 bind:this={heading} tabindex="-1">{$headingName(headingText)}</h1>
              {#if showsRequired(setup, current.id)}
                <span class="frs-tags"><span class="frs-required">{$t('frameleaf_setup_required')}</span></span>
              {/if}
            </header>
            <div class="frs-body">
              {#if formError}
                <p class="auth-error" role="alert">
                  <Icon icon={mdiAlertCircleOutline} size="16" /><span>{formError}</span>
                </p>
              {/if}
              {#if current.id === 'account' && existing}
                <div class="frs-choices two" role="radiogroup" aria-label={$t('frameleaf_setup_account_title')}>
                  <SetupChoiceCard
                    name="frs-keep"
                    value="local"
                    checked={!linked && choices.signIn === 'local'}
                    onchange={() => choose({ signIn: 'local' })}
                    icon={mdiAccountOutline}
                    title={$t('frameleaf_setup_keep_local')}
                    recommended
                  >
                    <span>{$t('frameleaf_setup_keep_local_body')}</span>
                  </SetupChoiceCard>
                  <SetupChoiceCard
                    name="frs-keep"
                    value="frameleaf"
                    checked={choices.signIn === 'frameleaf' || linked}
                    onchange={() => choose({ signIn: 'frameleaf' })}
                    icon="frameleaf"
                    title={$t('frameleaf_setup_link_frameleaf')}
                  >
                    <span>{$t('frameleaf_setup_link_frameleaf_body')}</span>
                  </SetupChoiceCard>
                </div>
                {#if choices.signIn === 'frameleaf' || linked}
                  <SetupFrameleafLink
                    mode="link"
                    {linked}
                    onLinked={() => link(true)}
                    onFallback={() => choose({ signIn: 'local' })}
                  />
                {/if}
              {:else if current.id === 'frameleaf-account'}
                <!-- Item 20: optional; the administrator above is local whatever happens here. -->
                {#if !linked}<p class="frs-lead">{$t('frameleaf_setup_frameleaf_account_lead')}</p>{/if}
                <SetupFrameleafAccount
                  name={choices.adminName}
                  email={choices.adminEmail}
                  {linked}
                  onLinked={() => link(true)}
                />
                {#if linked && backup}
                  <section class="frs-found" aria-labelledby="frs-found-title">
                    <header>
                      <span class="frs-found-icon"
                        ><Icon icon={mdiCloudCheckOutline} size="26" aria-hidden={true} /></span
                      >
                      <div>
                        <h2 id="frs-found-title">{$t('frameleaf_setup_found_title')}</h2>
                        <p>{$t('frameleaf_setup_found_body')}</p>
                      </div>
                    </header>
                    {@render facts([
                      [$t('frameleaf_setup_found_server'), backup.server],
                      [
                        $t('frameleaf_setup_found_last'),
                        formatDateTime(
                          new Date(backup.date),
                          {
                            year: 'numeric',
                            month: 'numeric',
                            day: 'numeric',
                            hour: 'numeric',
                            minute: 'numeric',
                            second: 'numeric',
                          },
                          $locale,
                        ),
                      ],
                      [$t('frameleaf_setup_stat_items'), formatCount(backup.items)],
                      [$t('size'), formatSize(Math.max(0, backup.bytes))],
                    ])}
                    <div class="frs-choices two" role="radiogroup" aria-label={$t('frameleaf_setup_found_title')}>
                      <SetupChoiceCard
                        name="frs-restore"
                        value="restore"
                        checked={choices.restore === 'restore'}
                        onchange={() => choose({ restore: 'restore' })}
                        icon={mdiBackupRestore}
                        title={$t('frameleaf_setup_found_restore')}
                      >
                        <span
                          >{look.isV2
                            ? $t('frameleaf_setup2_found_restore_body', {
                                values: {
                                  place: $placePath(
                                    'settings',
                                    'frameleaf_settings_area_backups',
                                    'frameleaf_backup_tab_restore',
                                  ),
                                },
                              })
                            : $t('frameleaf_setup_found_restore_body')}</span
                        >
                      </SetupChoiceCard>
                      <SetupChoiceCard
                        name="frs-restore"
                        value="fresh"
                        checked={choices.restore === 'fresh'}
                        onchange={() => choose({ restore: 'fresh' })}
                        icon={mdiSprout}
                        title={$t('frameleaf_setup_found_fresh')}
                      >
                        <span>{$t('frameleaf_setup_found_fresh_body')}</span>
                      </SetupChoiceCard>
                    </div>
                  </section>
                {/if}
              {:else if current.id === 'account'}
                {#if !choices.accountCreated}<p class="frs-lead">{$t('frameleaf_setup_account_lead')}</p>{/if}
                {#if choices.accountCreated}
                  <div class="frs-form">
                    <p class="frs-quiet">
                      <Icon icon={mdiCheckCircle} size="16" aria-hidden={true} />
                      {$t('frameleaf_setup_account_created', { values: { email: choices.adminEmail } })}
                    </p>
                  </div>
                {:else}
                  <!-- A real form: Enter in any field continues. Continue (below) is its submit button. -->
                  <form
                    id="frs-account-form"
                    class="frs-form"
                    novalidate
                    onsubmit={(event) => {
                      event.preventDefault();
                      void next();
                    }}
                  >
                    <!-- One live summary; each message is tied to its field with aria-describedby. -->
                    {#if fieldErrors > 0}
                      <p class="auth-error" role="alert">
                        <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
                        <span>{$t('frameleaf_setup_form_errors', { values: { count: fieldErrors } })}</span>
                      </p>
                    {/if}
                    <div class="auth-field">
                      <label for="frs-name">{$t('frameleaf_auth_name')}</label>
                      <input
                        id="frs-name"
                        autocomplete="name"
                        value={choices.adminName}
                        aria-invalid={errors.name ? true : undefined}
                        aria-describedby={errors.name ? 'frs-name-error' : undefined}
                        oninput={(event) => choose({ adminName: event.currentTarget.value })}
                      />
                    </div>
                    {#if errors.name}<p id="frs-name-error" class="auth-error frs-field-error">{errors.name}</p>{/if}
                    <div class="auth-field">
                      <label for="frs-email">{$t('frameleaf_auth_email')}</label>
                      <input
                        id="frs-email"
                        type="email"
                        autocomplete="username"
                        value={choices.adminEmail}
                        aria-invalid={errors.email ? true : undefined}
                        aria-describedby={errors.email ? 'frs-email-error' : undefined}
                        oninput={(event) => choose({ adminEmail: event.currentTarget.value })}
                      />
                    </div>
                    {#if errors.email}<p id="frs-email-error" class="auth-error frs-field-error">{errors.email}</p>{/if}
                    <AuthPasswordField
                      id="frs-password"
                      label={$t('frameleaf_auth_password')}
                      bind:value={secrets.password}
                      invalid={!!errors.password}
                      describedBy={errors.password ? 'frs-password-quality frs-password-error' : 'frs-password-quality'}
                    />
                    <AuthPasswordQuality id="frs-password-quality" password={secrets.password} />
                    {#if errors.password}<p id="frs-password-error" class="auth-error frs-field-error">
                        {errors.password}
                      </p>{/if}
                    <AuthPasswordField
                      id="frs-confirm"
                      label={$t('frameleaf_auth_confirm_password')}
                      bind:value={secrets.confirm}
                      invalid={!!errors.confirm}
                      describedBy={errors.confirm ? 'frs-confirm-error' : undefined}
                    />
                    {#if errors.confirm}<p id="frs-confirm-error" class="auth-error frs-field-error">
                        {errors.confirm}
                      </p>{/if}
                    <p class="auth-note">{$t('frameleaf_setup_password_note')}</p>
                  </form>
                {/if}
                {#if !choices.accountCreated || accountSessionPending}
                  <SetupAdminSecurity
                    mode={choices.adminSecurity}
                    {passkeyAvailable}
                    {passkeyAdded}
                    {authenticatorAdded}
                    {totpSetup}
                    {totpCode}
                    {recoveryCodes}
                    busy={busy || securityBusy}
                    error={securityError}
                    onMode={chooseAdminSecurity}
                    onAddPasskey={() => void addAdminPasskey(false)}
                    onStartAuthenticator={() => void startAdminAuthenticator()}
                    onCode={(value) => {
                      totpCode = value;
                      securityError = '';
                    }}
                    onVerifyCode={() => void verifyAdminAuthenticator()}
                    onDownloadCodes={downloadAdminRecoveryCodes}
                  />
                {/if}
              {:else if current.id === 'household'}
                <SetupHousehold
                  people={choices.household}
                  error={errors.household}
                  onchange={(household) => choose({ household })}
                />
              {:else if current.id === 'library'}
                <!-- Item 4: the location is set where Frameleaf is installed, so it reads as text, not a field. -->
                <section class="frs-panel frs-location" aria-labelledby="frs-storage-label">
                  <span class="frs-location-label" id="frs-storage-label">{$t('frameleaf_setup_storage_location')}</span
                  >
                  <span class="frs-location-path">
                    <Icon icon={mdiFolderOutline} size="18" aria-hidden={true} />
                    <code aria-describedby="frs-storage-check">{storage?.path ?? '…'}</code>
                  </span>
                  <p
                    id="frs-storage-check"
                    class="frs-check"
                    data-status={storage && !storageChecking ? (storage.writable ? 'ok' : 'error') : 'checking'}
                    aria-live="polite"
                  >
                    {#if !storage || storageChecking}
                      <Icon icon={mdiLoading} size="16" class="frs-spin" aria-hidden={true} />{$t(
                        'frameleaf_setup_storage_checking',
                      )}
                    {:else if storage.writable}
                      <Icon icon={mdiCheckCircle} size="16" aria-hidden={true} />{$t('frameleaf_setup_storage_ok', {
                        values: { free: formatSize(Math.max(0, storage.freeBytes)) },
                      })}
                    {:else}
                      <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />{$t(
                        'frameleaf_setup_error_storage',
                      )}
                    {/if}
                  </p>
                  {#if look.isV2 && storage && !storage.writable}
                    <button
                      type="button"
                      class="button su2-check-again"
                      aria-describedby="frs-storage-check"
                      disabled={storageChecking}
                      onclick={() => void checkStorage()}
                    >
                      <Icon icon={mdiRefresh} size="18" aria-hidden={true} />{$t('frameleaf_dupes_check_again')}
                    </button>
                  {/if}
                  <p class="frs-location-note">
                    {look.isV2
                      ? $t('frameleaf_setup2_storage_note', {
                          values: { place: $placePath('settings', 'frameleaf_settings2_page_storage') },
                        })
                      : $t('frameleaf_setup_storage_note')}
                  </p>
                </section>
                <SetupChange>
                  {#snippet summary()}
                    <strong>
                      {$t('frameleaf_setup_layout_summary', { values: { layout: $t(preset.label) } })}
                      {#if preset.recommended}<SetupRecommended />{/if}
                    </strong>
                    <span class="frs-path">
                      {#each pathParts as part, index (index)}
                        <span style:animation-delay="{index * 80}ms"
                          >{part}{index < pathParts.length - 1 ? '/' : ''}</span
                        >
                      {/each}
                    </span>
                  {/snippet}
                  {@render layoutChoices(false)}
                </SetupChange>
              {:else if current.id === 'library-check'}
                <div class="frs-health" data-state={libraryCheck}>
                  <div class="frs-health-ring" aria-hidden="true">
                    <Icon icon={libraryCheck === 'known' ? mdiShieldCheck : mdiShieldOutline} size="34" />
                  </div>
                  <div role="status">
                    {#if libraryCheck === 'loading'}
                      <strong>{$t('frameleaf_setup_health_checking')}</strong>
                      <span>{$t('frameleaf_setup_health_body')}</span>
                    {:else if libraryCheck === 'unknown'}
                      <strong>{$t('frameleaf_setup_health_unknown')}</strong>
                      <span>{$t('frameleaf_setup_health_unknown_body')}</span>
                    {:else}
                      <strong>
                        {$t('frameleaf_setup_health_healthy', {
                          values: {
                            healthy: formatCount(Math.max(0, items - (health?.missing ?? 0) - (health?.damaged ?? 0))),
                            count: formatCount(items),
                          },
                        })}
                      </strong>
                      <span>{$t('frameleaf_setup_health_body')}</span>
                    {/if}
                  </div>
                </div>
                <!-- Static tiles: Library Care opens only once setup is finished. -->
                <div class="frs-health-grid">
                  {#each [[mdiFolderSearchOutline, health?.missing, 'frameleaf_setup_health_missing'], [mdiImageBrokenVariant, health?.damaged, 'frameleaf_setup_health_damaged']] as const as [icon, found, label] (label)}
                    <div class="frs-health-card" class:warn={(found ?? 0) > 0}>
                      <Icon {icon} size="20" aria-hidden={true} />
                      <strong>
                        {#if libraryCheck === 'known' && found !== undefined}
                          <CountUp value={found} />
                        {:else if libraryCheck === 'loading'}
                          <span class="frs-skeleton" aria-hidden="true"></span>
                        {:else}
                          <span aria-hidden="true">—</span>
                        {/if}
                      </strong>
                      <span>{$t(label)}</span>
                      {#if libraryCheck === 'unknown'}
                        <small>{$t('frameleaf_setup_health_not_checked')}</small>
                      {:else if (found ?? 0) > 0}
                        <small>{$t('frameleaf_setup_health_review_after')}</small>
                      {/if}
                    </div>
                  {/each}
                </div>
                <SetupChange>
                  {#snippet summary()}
                    <strong>{$t('frameleaf_setup_layout_keep')}</strong>
                    <code>{examplePath(choices.layout)}</code>
                  {/snippet}
                  <div class="frs-warning">
                    <Icon icon={mdiAlertOutline} size="18" aria-hidden={true} />
                    <span>{$t('frameleaf_setup_layout_warning')}</span>
                  </div>
                  {@render layoutChoices(true)}
                </SetupChange>
              {:else if current.id === 'desktop'}
                <SetupDesktop
                  flow={setup.flow}
                  status={choices.desktop}
                  {comparison}
                  library={existing
                    ? $t('frameleaf_setup_desktop_library_existing', {
                        values: { count: formatCount(comparison.items) },
                      })
                    : $t('frameleaf_setup_desktop_library_new', { values: { count: formatCount(comparison.items) } })}
                  serverGpu={gpu ? hardwareName(hardware?.ml) : ''}
                  {serverSpecs}
                  address={globalThis.location?.origin ?? ''}
                  {computer}
                  onset={(status) => (setup = setDesktop(setup, status))}
                  onanother={anotherComputer}
                />
              {:else if current.id === 'processing'}
                <section class="frs-hardware" aria-label={$t('frameleaf_setup_hardware_label')}>
                  <header>
                    <Icon icon={mdiChip} size="20" aria-hidden={true} />
                    <strong>{$t('frameleaf_setup_hardware_title')}</strong>
                    {#if onDesktop}
                      <span class="frs-ok"
                        ><Icon icon={mdiCheckCircle} size="14" aria-hidden={true} />
                        {computerGpu
                          ? $t('frameleaf_setup_gpu_ready_on', { values: { name: computerName } })
                          : $t('frameleaf_setup_desktop_signed_in', { values: { name: computerName } })}</span
                      >
                    {:else if hardware?.ml.reachable && !gpu}
                      <span class="frs-ok warn"
                        ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                        {$t('frameleaf_setup_desktop_no_gpu')}</span
                      >
                    {:else if gpu}
                      <span class="frs-ok"
                        ><Icon icon={mdiCheckCircle} size="14" aria-hidden={true} />
                        {$t('frameleaf_setup_gpu_ready')}</span
                      >
                    {/if}
                  </header>
                  {#if hardware}
                    {@render facts([
                      ...(serverSpecs
                        ? [[$t('frameleaf_setup_hardware_processor_memory'), serverSpecs] as [string, string]]
                        : []),
                      [
                        $t('frameleaf_setup_hardware_ml'),
                        hardwareName(hardware.ml) || $t('frameleaf_setup_hardware_cpu'),
                      ],
                      [
                        $t('frameleaf_setup_hardware_server'),
                        hardwareName(hardware.server) || $t('frameleaf_setup_hardware_cpu'),
                      ],
                      ...(choices.desktop === 'connected'
                        ? [
                            [
                              $t('frameleaf_setup_desktop_title'),
                              [computerName, computerGpu].filter(Boolean).join(' · '),
                            ] as [string, string],
                          ]
                        : []),
                    ])}
                  {:else}
                    <p class="frs-quiet">
                      {look.isV2
                        ? $t('frameleaf_setup2_hardware_unknown', {
                            values: {
                              place: $placePath(
                                'settings',
                                'frameleaf_computers_page_computers',
                                'frameleaf_computers_page_hardware',
                              ),
                            },
                          })
                        : $t('frameleaf_setup_hardware_unknown')}
                    </p>
                  {/if}
                </section>
                <SetupChange>
                  {#snippet summary()}
                    {#if keepModel}
                      <strong>{keepModelTitle}</strong>
                    {:else}
                      <strong>
                        {$t('frameleaf_setup_tier_models', { values: { tier: $t(tier.label) } })}
                        {#if tier.id === recommendedTierId}<SetupRecommended />{/if}
                      </strong>
                      <span>{$t(tier.summary)}</span>
                    {/if}
                  {/snippet}
                  <div class="frs-radios" role="radiogroup" aria-label={$t('frameleaf_setup_tier_label')}>
                    {#if offerKeepModel}
                      <SetupRadio
                        name="frs-tier"
                        value={KEEP_MODEL}
                        checked={keepModel}
                        onchange={() => choose({ model: KEEP_MODEL, modelChosen: true, keptModel: currentModelName })}
                        title={keepModelTitle}
                        detail={$t('frameleaf_setup_tier_keep_detail')}
                      />
                    {/if}
                    {#each modelTiers as entry (entry.id)}
                      <SetupRadio
                        name="frs-tier"
                        value={entry.id}
                        checked={choices.model === entry.id}
                        onchange={() => choose({ model: entry.id, modelChosen: true })}
                        title={$t('frameleaf_setup_tier_models', { values: { tier: $t(entry.label) } })}
                        detail={$t(entry.summary)}
                        recommended={entry.id === recommendedTierId}
                      />
                    {/each}
                  </div>
                </SetupChange>
                {#if existing && !keepModel}
                  <p class="frs-estimate">
                    <Icon icon={mdiTimerSandComplete} size="18" aria-hidden={true} />
                    <span>
                      {onDesktop
                        ? $t(
                            activeMeasured
                              ? 'frameleaf_setup_reindex_estimate_desktop'
                              : 'frameleaf_setup_reindex_estimate_desktop_rough',
                            {
                              values: { count: formatCount(items), hours, name: computerName },
                            },
                          )
                        : $t(
                            activeMeasured
                              ? 'frameleaf_setup_reindex_estimate'
                              : 'frameleaf_setup_reindex_estimate_rough',
                            { values: { count: formatCount(items), hours } },
                          )}
                    </span>
                  </p>
                {/if}
                {#if holdsScan(choices)}
                  <p class="frs-estimate">
                    <Icon icon={mdiPauseCircleOutline} size="18" aria-hidden={true} />
                    <span>{$t('frameleaf_setup_hold_note')}</span>
                  </p>
                {/if}
                <div
                  class="frs-choices"
                  class:three={options.length === 3}
                  class:two={options.length !== 3}
                  role="radiogroup"
                  aria-label={$t('frameleaf_setup_where_label')}
                >
                  <!-- Only once a Desktop has signed in; until then the Desktop step is where it's offered. -->
                  {#if options.includes('desktop')}
                    <SetupChoiceCard
                      name="frs-where"
                      value="desktop"
                      checked={onDesktop}
                      onchange={() => choose({ processing: 'desktop' })}
                      icon={mdiLaptop}
                      title={$t('frameleaf_setup_where_desktop')}
                      recommended
                    >
                      <span>
                        {existing && !keepModel
                          ? $t(
                              desktopMeasured
                                ? 'frameleaf_setup_where_desktop_body_hours'
                                : 'frameleaf_setup_where_desktop_body_hours_rough',
                              {
                                values: { hours: desktopHours, name: computerName },
                              },
                            )
                          : $t('frameleaf_setup_where_desktop_body', { values: { name: computerName } })}
                      </span>
                    </SetupChoiceCard>
                  {/if}
                  <SetupChoiceCard
                    name="frs-where"
                    value="local"
                    checked={choices.processing === 'local'}
                    onchange={() => choose({ processing: 'local' })}
                    icon={mdiServerOutline}
                    title={existing ? $t('frameleaf_setup_where_here') : $t('frameleaf_setup_where_local_only')}
                  >
                    <span>
                      {existing && !keepModel
                        ? $t(
                            serverMeasured
                              ? 'frameleaf_setup_where_here_body'
                              : 'frameleaf_setup_where_here_body_rough',
                            { values: { hours: serverHours } },
                          )
                        : $t('frameleaf_setup_where_local_only_body')}
                    </span>
                  </SetupChoiceCard>
                  {#if options.includes('cloud')}
                    <SetupChoiceCard
                      name="frs-where"
                      value="cloud"
                      checked={choices.processing === 'cloud'}
                      onchange={() => choose({ processing: 'cloud' })}
                      icon={mdiCloudOutline}
                      title={$t('frameleaf_setup_where_cloud')}
                    >
                      <span>{$t('frameleaf_setup_where_cloud_body')}</span>
                    </SetupChoiceCard>
                  {/if}
                  {#if existing}
                    <SetupChoiceCard
                      name="frs-where"
                      value="later"
                      checked={choices.processing === 'later'}
                      onchange={() => choose({ processing: 'later' })}
                      icon={mdiClockOutline}
                      title={$t('frameleaf_setup_where_later')}
                    >
                      <span>{$t('frameleaf_setup_where_later_body')}</span>
                    </SetupChoiceCard>
                  {/if}
                </div>
                {#if existing}<p class="auth-note">{$t('frameleaf_setup_jobs_note')}</p>{/if}
              {:else if current.id === 'protection'}
                <div class="frs-switches">
                  <SetupSwitch
                    label={$t('frameleaf_setup_nightly_title')}
                    description={choices.nightlyBackup
                      ? $t('frameleaf_setup_nightly_on')
                      : $t('frameleaf_setup_nightly_off')}
                    checked={choices.nightlyBackup}
                    onchange={(nightlyBackup) => choose({ nightlyBackup })}
                  />
                </div>
                {#if linked}
                  <!-- FL-544: Frameleaf Cloud as one purchase, with the price said here -->
                  <section class="frs-cloud-backup">
                    <header>
                      <span class="frs-found-icon"><Icon icon={mdiCloudOutline} size="24" aria-hidden={true} /></span>
                      <div>
                        <h2>{$t('frameleaf_setup_cloud_title')}</h2>
                        <p>{$t('frameleaf_setup_cloud_body')}</p>
                      </div>
                    </header>
                    {#if cloudBundle}
                      <p class="frs-later">
                        <Icon icon={mdiClockOutline} size="14" aria-hidden={true} />{$t('frameleaf_setup_cloud_price', {
                          values: { price: cloudBundle },
                        })}
                      </p>
                    {/if}
                    <div class="frs-choices two">
                      <button type="button" class="button primary" onclick={() => (getCloud = true)}
                        >{$t('frameleaf_get_cloud')}</button
                      >
                      <span class="frs-quiet">{$t('frameleaf_setup_cloud_later')}</span>
                    </div>
                  </section>
                  {#if getCloud}
                    {#await import('$lib/components/frameleaf/cloud/GetCloudSheet.svelte') then { default: GetCloudSheet }}
                      <GetCloudSheet feature="backup" close={() => (getCloud = false)} />
                    {/await}
                  {/if}
                {:else}
                  <p class="frs-quiet">
                    <Icon icon={mdiInformationOutline} size="16" aria-hidden={true} />{$t(
                      'frameleaf_setup_cloud_backup_needs_account',
                    )}
                  </p>
                {/if}
              {:else if current.id === 'privacy'}
                <div class="frs-switches">
                  <SetupSwitch
                    label={$t('frameleaf_setup_privacy_updates')}
                    description={$t('frameleaf_setup_privacy_updates_body')}
                    checked={choices.updates}
                    onchange={(updates) => choose({ updates })}
                  />
                  <SetupSwitch
                    label={$t('frameleaf_setup_privacy_map')}
                    description={$t('frameleaf_setup_privacy_map_body')}
                    checked={choices.map}
                    onchange={(map) => choose({ map })}
                  />
                </div>
                {#if existing}
                  <p class="frs-quiet">
                    <Icon icon={mdiShieldLockOutline} size="16" aria-hidden={true} />{$t(
                      'frameleaf_setup_privacy_quiet',
                    )}
                  </p>
                {/if}
              {:else if current.id === 'people'}
                <p class="frs-lead">{$t('frameleaf_setup_people_lead', { values: { count: people.length } })}</p>
                <div class="frs-people">
                  <ul class="frs-people-list">
                    {#each people.slice(0, 6) as person (person.id)}
                      <li>
                        <span class="frs-avatar">{person.name.slice(0, 1).toUpperCase()}</span>
                        <div>
                          <strong>{person.name}</strong>
                          <span>{$t('frameleaf_setup_people_keeps')}</span>
                        </div>
                      </li>
                    {/each}
                  </ul>
                  <div class="frs-people-preview" aria-label={$t('frameleaf_setup_people_preview')}>
                    <span class="frs-eyebrow">{$t('frameleaf_setup_people_preview')}</span>
                    <strong>{$t('frameleaf_setup_tool_title')}</strong>
                    {#each accountToolSections as section (section.id)}
                      <span><Icon icon={mdiCheck} size="16" aria-hidden={true} />{$t(section.title)}</span>
                    {/each}
                  </div>
                </div>
              {:else if current.id === 'imports'}
                <SetupImports />
              {:else if current.id === 'ready'}
                <!-- While Frameleaf opens, the ticks clear and land again as the choices are saved. -->
                <ul class="frs-ready" use:staggerIn data-finishing={finishPhase ? true : undefined}>
                  {#each summaryRows as [label, value], index (label)}
                    <li data-saved={choicesSaved || undefined} style:--i={index}>
                      <span class="frs-ready-check"><Icon icon={mdiCheck} size="14" aria-hidden={true} /></span>
                      <span>{label}</span>
                      <strong>{value}</strong>
                    </li>
                  {/each}
                </ul>
                {#if choices.restore === 'restore' && linked && backup}
                  <div class="frs-handoff">
                    <Icon icon={mdiBackupRestore} size="20" aria-hidden={true} />
                    <span
                      >{look.isV2
                        ? $t('frameleaf_setup2_restore_next', {
                            values: {
                              server: backup.server,
                              place: $placePath(
                                'settings',
                                'frameleaf_settings_area_backups',
                                'frameleaf_cc_section_cloud_backup',
                              ),
                            },
                          })
                        : $t('frameleaf_setup_restore_next', { values: { server: backup.server } })}</span
                    >
                  </div>
                {/if}
                <section class="frs-jobs" aria-label={$t('frameleaf_setup_jobs_label')}>
                  {#each jobs as job (job.id)}
                    <div>
                      <span class="frs-pulse" aria-hidden="true"></span>
                      <strong>{job.label}</strong>
                      <span>{job.detail}</span>
                    </div>
                  {:else}
                    <div>
                      <strong>{$t('frameleaf_setup_jobs_none')}</strong>
                      <span>{$t('frameleaf_setup_jobs_none_body')}</span>
                    </div>
                  {/each}
                  {#if jobs.length > 0}
                    <p class="frs-later">
                      <Icon icon={mdiClockOutline} size="14" aria-hidden={true} />{$t(
                        'frameleaf_setup_jobs_follow_after',
                      )}
                    </p>
                  {/if}
                </section>
                {#if signedIn}
                  {#await import('$lib/components/frameleaf/setup/SetupPhoneCode.svelte') then { default: SetupPhoneCode }}
                    <SetupPhoneCode />
                  {/await}
                {/if}
                {#if invites.length > 0}
                  <section class="frs-invites" aria-labelledby="frs-invites-heading">
                    <h2 id="frs-invites-heading">{$headingName($t('frameleaf_setup_invites_title'))}</h2>
                    <ul>
                      {#each invites as person (normalizeEmail(person.email))}
                        {@const entry = householdLinks[normalizeEmail(person.email)]}
                        <li>
                          <div>
                            <strong>{person.name}</strong>
                            <span>{person.email}</span>
                            {#if entry?.error}
                              <span class="frs-invite-error" role="alert">{entry.error}</span>
                            {/if}
                          </div>
                          <button
                            type="button"
                            class="button"
                            disabled={entry?.status === 'creating'}
                            onclick={() => void copySetupLink(person)}
                          >
                            {#if entry?.status === 'creating'}
                              <Icon icon={mdiLoading} size="16" class="frs-spin" aria-hidden={true} />{$t(
                                'frameleaf_setup_invites_creating',
                              )}
                            {:else if entry?.copied}
                              <Icon icon={mdiCheck} size="16" aria-hidden={true} />{$t(
                                'frameleaf_setup_invites_copied',
                              )}
                            {:else if entry?.status === 'error'}
                              <Icon icon={mdiRefresh} size="16" aria-hidden={true} />{$t(
                                'frameleaf_setup_invites_retry',
                              )}
                            {:else}
                              <Icon icon={mdiContentCopy} size="16" aria-hidden={true} />{$t(
                                'frameleaf_setup_invites_copy',
                              )}
                            {/if}
                          </button>
                        </li>
                      {/each}
                    </ul>
                    <p class="auth-note">{$t('frameleaf_setup_invites_note')}</p>
                  </section>
                {/if}
                <div class="frs-theme" role="radiogroup" aria-label={$t('frameleaf_setup_theme_after')}>
                  <span>{$t('frameleaf_setup_theme_after')}</span>
                  {#each [['dark', 'dark', mdiMoonWaningCrescent], ['light', 'light', mdiWhiteBalanceSunny]] as const as [value, label, icon] (value)}
                    <label class:checked={choices.theme === value}>
                      <input
                        type="radio"
                        name="frs-theme"
                        {value}
                        checked={choices.theme === value}
                        onchange={() => choose({ theme: value })}
                      />
                      <Icon {icon} size="16" aria-hidden={true} />{$t(label)}
                    </label>
                  {/each}
                </div>
                {#if two}<two.SetupView />{/if}
              {/if}
            </div>
          </div>
        {/key}
        <div class="frs-nav">
          <button
            type="button"
            class="button"
            onclick={() => void go(setup.step - 1)}
            disabled={setup.step === 0 || busy}
          >
            <Icon icon={mdiArrowLeft} size="16" aria-hidden={true} />{$t('back')}
          </button>
          <div>
            {#if last}
              <button
                type="button"
                class="button primary frs-open"
                onclick={() => void finish()}
                disabled={busy || serverLoading}
                aria-busy={busy || undefined}
              >
                {#if finishPhase}
                  <Icon icon={mdiLoading} size={ICON_SIZE.md} class="frs-spin" aria-hidden={true} />
                  <span role="status">
                    {finishPhase === 'saving'
                      ? $t('frameleaf_setup_finish_saving')
                      : finishPhase === 'starting'
                        ? $t('frameleaf_setup_finish_starting')
                        : $t('frameleaf_setup_finish_opening')}
                  </span>
                {:else if look.isV2 && serverLoading}
                  <!-- Why it can't be pressed yet: the server is still being read. -->
                  <Icon icon={mdiLoading} size={ICON_SIZE.md} class="frs-spin" aria-hidden={true} />
                  <span role="status">{$t('frameleaf_setup_working')}</span>
                {:else}
                  {$t('frameleaf_setup_open')}<Icon icon={mdiArrowRight} size="16" aria-hidden={true} />
                {/if}
              </button>
            {:else}
              <!--
                On the administrator form this is the form's submit button, so Enter and Continue agree.
                It is a separate element from the plain Continue: were one button to change type as the
                step changes, the click that arrives at the form would also submit it, and the form
                would open already marked with errors.
              -->
              {#if current.id === 'frameleaf-account' && !linked}
                <!-- Item 20: the account form has its own button; here the administrator moves on without one. -->
                <button type="button" class="button" onclick={() => void next()} disabled={busy}>
                  {$t('frameleaf_setup_skip_for_now')}<Icon icon={mdiArrowRight} size="16" aria-hidden={true} />
                </button>
              {:else if current.id === 'household' && householdEmpty}
                <button type="button" class="button" onclick={() => void next()} disabled={busy}>
                  {$t('frameleaf_setup_skip_for_now')}<Icon icon={mdiArrowRight} size="16" aria-hidden={true} />
                </button>
              {:else if current.id === 'desktop' && choices.desktop === 'waiting'}
                <!-- Not a dead end, but not the easy way on either: it opens the two ways to go without Desktop. -->
                <button type="button" class="button" onclick={goWithoutDesktop} disabled={busy}>
                  {$t('frameleaf_setup_desktop_continue_without')}
                </button>
              {:else if accountForm}
                <button
                  type="submit"
                  form="frs-account-form"
                  class="button primary"
                  aria-disabled={blocked || busy || undefined}
                  aria-busy={busy || undefined}
                >
                  {@render continueLabel()}
                </button>
              {:else}
                <button
                  type="button"
                  class="button primary"
                  onclick={() => void next()}
                  aria-disabled={blocked || busy || undefined}
                  aria-busy={busy || undefined}
                >
                  {@render continueLabel()}
                </button>
              {/if}
            {/if}
          </div>
        </div>
        <footer class="frs-foot">
          <span class="auth-note">{$t('frameleaf_setup_saved_note')}</span>
          {#if signedIn}
            <!-- A way out when setup can't finish; the app's own sign-out page ends the session. -->
            <a class="auth-link" href={Route.logout()}>{$t('frameleaf_setup_sign_out')}</a>
          {/if}
        </footer>
      </main>
      {#if two}<two.SetupPhoto chapter={current.chapter} />{/if}
    </div>
  {/if}
</section>

<style>
  .frs-root {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--fl-canvas);
    color-scheme: dark;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  /* Each step moves focus to its heading so it is read; only a keyboard move shows the ring. */
  h1:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
    border-radius: var(--fl-radius-xs);
  }
</style>
