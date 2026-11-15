<script lang="ts">
	import { invalidate, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import PageTabs from '#lib/components/layout/PageTabs.svelte';
	import { hashTab } from '#lib/components/layout/hash-tab.js';
	import Avatar from '#lib/components/profile/Avatar.svelte';
	import BaseModal from '#lib/components/modals/BaseModal.svelte';
	import LeaveEpochDialog from '#lib/components/modals/LeaveEpochDialog.svelte';
	import PersonPicker from '#lib/components/PersonPicker.svelte';
	import PaletteEditor from '#lib/components/settings/PaletteEditor.svelte';
	import { messageOf } from '#lib/components/feedback/error-message.js';
	import { leaveTreeApi } from '#lib/api/members.js';
	import {
		leaveEpoch,
		removeMyAvatar,
		saveMyName,
		uploadMyAvatar,
		useMyAccessPicture
	} from '#lib/api/profile.js';
	import {
		saveDefaultTree,
		saveHomePerson,
		saveSelfPerson,
		saveMySettings,
		saveViewMode
	} from '#lib/api/settings.js';
	import { signOutHref } from '#lib/shared/access.js';
	import { MAX_DISPLAY_NAME_LENGTH } from '#lib/shared/profile.js';
	import { SETTINGS_DEPENDENCY, type SettingsPatch } from '#lib/shared/settings.js';
	import { treePath } from '#lib/shared/tree-slug.js';
	import {
		LAYOUT_MODES,
		LAYOUT_MODE_VALUES,
		MODE_LABELS,
		parseLayoutMode
	} from '#lib/shared/view-mode.js';
	import type { PageData } from './$types';

	interface Props {
		data: PageData;
	}

	let { data }: Props = $props();

	const TABS = [
		{ id: 'profile', label: 'Profile' },
		{ id: 'trees', label: 'My trees' },
		{ id: 'appearance', label: 'Appearance' },
		{ id: 'leave', label: 'Leave Epoch' }
	] as const;
	const tab = $derived(hashTab(page.url.hash, ['profile', 'trees', 'appearance', 'leave']));

	const quietButton =
		'inline-flex min-h-9 cursor-pointer items-center justify-center rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-800 shadow-xs focus-ring transition-colors hover:bg-stone-100 disabled:opacity-50';

	const profile = $derived(data.profile);
	const settings = $derived(data.settings);

	// Profile
	// Follows the stored name until the person types; reset once a save lands.
	let draft = $state<string | null>(null);
	const name = $derived(draft ?? profile.name ?? '');
	let isBusy = $state(false);
	let message = $state<{ text: string; isError: boolean } | null>(null);

	// The header reads the viewer from the root layout, so everything is reloaded after a change.
	async function run(action: () => Promise<unknown>, done: string) {
		isBusy = true;
		message = null;
		try {
			await action();
			await invalidateAll();
			draft = null;
			message = { text: done, isError: false };
		} catch (error) {
			message = { text: messageOf(error, 'Something went wrong.'), isError: true };
		} finally {
			isBusy = false;
		}
	}

	function chooseFile(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		const file = input.files?.[0];
		// Cleared so choosing the same file again after a failure still fires.
		input.value = '';
		if (file) void run(() => uploadMyAvatar(file), 'Picture updated.');
	}

	// Appearance
	// The root layout reads the palette every page paints with; reloading it repaints them all.
	async function saveMine(patch: SettingsPatch) {
		await saveMySettings(patch);
		await invalidate(SETTINGS_DEPENDENCY);
	}
	// Follows the stored choice; flipped at once on change so the box answers before the save does.
	let isMotionReduced = $derived(settings.user.isMotionReduced ?? false);
	let isSavingMotion = $state(false);
	let motion = $state<{ text: string; isError: boolean } | null>(null);
	async function saveMotion(isChecked: boolean) {
		isMotionReduced = isChecked;
		isSavingMotion = true;
		motion = null;
		try {
			// Off clears the choice rather than storing false: there is no site default to override.
			await saveMine({ isMotionReduced: isChecked ? true : null });
			motion = { text: 'Saved', isError: false };
		} catch (error) {
			isMotionReduced = !isChecked;
			motion = { text: messageOf(error, 'Could not save the setting.'), isError: true };
		} finally {
			isSavingMotion = false;
		}
	}

	// My trees
	const trees = $derived(data.trees);
	const defaultTreeId = $derived(trees.find((t) => t.isDefault)?.id ?? null);
	let isSavingTree = $state(false);
	let treesMessage = $state<{ text: string; isError: boolean } | null>(null);

	async function saveTree(work: () => Promise<void>, done: string) {
		isSavingTree = true;
		treesMessage = null;
		try {
			await work();
			await invalidateAll();
			treesMessage = { text: done, isError: false };
		} catch (error) {
			treesMessage = { text: messageOf(error, 'Could not save that.'), isError: true };
		} finally {
			isSavingTree = false;
		}
	}
	const setDefault = (id: string | null, treeName: string) =>
		saveTree(
			() => saveDefaultTree(id),
			id ? `Saved: ${treeName} opens first.` : 'Saved: Epoch opens your latest tree.'
		);
	const setViewMode = (id: string, treeName: string, value: string) =>
		saveTree(
			() => saveViewMode(id, parseLayoutMode(value)),
			`Saved: ${treeName} opens in ${value ? MODE_LABELS[parseLayoutMode(value)!] : 'Flat'}.`
		);

	// Leaving is confirmed in a dialog first; the request runs from the dialog's button only.
	let leavingTree = $state<{ id: string; name: string } | null>(null);
	const soleOwnerIds = $derived(new Set(data.leave.soleOwnerTrees.map((t) => t.id)));
	const confirmLeave = () => {
		const tree = leavingTree;
		leavingTree = null;
		if (tree) void saveTree(() => leaveTreeApi(tree.id), `Left ${tree.name}.`);
	};

	const homeName = (id: string) => data.homePersonNames[id] ?? null;
	const setHomePerson = (
		id: string,
		treeName: string,
		person: { id: string; name: string } | null
	) =>
		saveTree(
			async () => {
				await saveHomePerson(id, person?.id ?? null);
			},
			person
				? `Saved: ${treeName} starts at ${person.name}.`
				: `Saved: ${treeName} has no starting person.`
		);

	const selfName = (id: string) => data.selfPersonNames[id] ?? null;
	const setSelfPerson = (
		id: string,
		treeName: string,
		person: { id: string; name: string } | null
	) =>
		saveTree(
			async () => {
				await saveSelfPerson(id, person?.id ?? null);
			},
			person
				? `Saved: you are ${person.name} in ${treeName}.`
				: `Saved: you are not linked to a person in ${treeName}.`
		);

	// Leave Epoch
	let isLeaveOpen = $state(false);
	let isLeaving = $state(false);
	let leaveError = $state<string | null>(null);

	async function leave() {
		isLeaving = true;
		leaveError = null;
		try {
			await leaveEpoch(profile.email);
			// A full load, not goto: the Access session is what ends, and it is cleared by the server.
			window.location.assign(signOutHref(page.url.origin));
		} catch (error) {
			leaveError = messageOf(error, 'Something went wrong.');
			isLeaving = false;
		}
	}
</script>

<svelte:head>
	<title>Account · Epoch</title>
</svelte:head>

<div class="flex flex-col gap-6">
	<header>
		<h1 class="text-2xl font-bold text-stone-900">Account</h1>
		<p class="mt-1 text-sm text-stone-600">
			Your profile and preferences. They apply in every tree you belong to.
		</p>
	</header>

	<div>
		<PageTabs
			label="Account"
			tabs={TABS.map((t) => ({ href: `#${t.id}`, label: t.label, isCurrent: t.id === tab }))}
		/>
		{#if tab === 'profile'}
			<section
				id="profile-tab"
				aria-label="Profile"
				class="flex max-w-3xl scroll-mt-24 flex-col gap-4"
			>
				<div class="flex flex-wrap items-center gap-4">
					<Avatar name={profile.name} email={profile.email} src={profile.avatarUrl} size="lg" />
					<div class="flex flex-wrap gap-2">
						<label
							class="{quietButton} has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-emerald-600 has-[:focus-visible]:ring-offset-2 {isBusy
								? 'opacity-50'
								: ''}"
						>
							Upload a picture
							<input
								type="file"
								accept="image/jpeg,image/png,image/gif,image/webp,image/avif"
								class="sr-only"
								disabled={isBusy}
								onchange={chooseFile}
							/>
						</label>
						{#if profile.canUseAccessPicture}
							<button
								type="button"
								class={quietButton}
								disabled={isBusy}
								onclick={() => void run(useMyAccessPicture, 'Using your Google picture.')}
							>
								Use my Google picture
							</button>
						{/if}
						{#if profile.avatarUrl}
							<button
								type="button"
								class={quietButton}
								disabled={isBusy}
								onclick={() => void run(removeMyAvatar, 'Picture removed.')}
							>
								Remove picture
							</button>
						{/if}
					</div>
				</div>
				<p class="text-xs text-stone-600">
					JPEG, PNG, GIF, WebP or AVIF, up to 2 MB. Without one, your initials are shown.
				</p>
				<div>
					<label class="field-label" for="profile-email">Email</label>
					<input
						id="profile-email"
						class="field-input bg-stone-100"
						value={profile.email}
						readonly
					/>
					<p class="mt-1 text-xs text-stone-600">Set by your sign-in; it cannot be changed here.</p>
				</div>
				<form
					class="flex flex-col gap-2"
					onsubmit={(event) => {
						event.preventDefault();
						void run(() => saveMyName(name), 'Name saved.');
					}}
				>
					<label class="field-label" for="profile-name">Display name</label>
					<input
						id="profile-name"
						class="field-input"
						value={name}
						maxlength={MAX_DISPLAY_NAME_LENGTH}
						required
						oninput={(event) => (draft = event.currentTarget.value)}
					/>
					<div>
						<button type="submit" class="btn-primary" disabled={isBusy || !name.trim()}>
							Save name
						</button>
					</div>
				</form>
				<p
					role="status"
					class="min-h-5 text-sm font-medium {message?.isError
						? 'text-red-800'
						: 'text-emerald-900'}"
				>
					{message?.text ?? ''}
				</p>
			</section>
		{:else if tab === 'trees'}
			<section
				id="trees-tab"
				aria-label="My trees"
				class="flex max-w-3xl scroll-mt-24 flex-col gap-3"
			>
				<p class="text-sm text-stone-600">
					{#if trees.length > 1}
						Your default tree is the one Epoch opens when you sign in or select the Epoch mark.
					{:else}
						Your default tree is the one Epoch opens when you sign in.
					{/if}
					A tree opens in the view you choose here, and on the person you start at, unless a link names
					another.
				</p>
				{#if trees.length === 0}
					<p class="text-sm text-stone-700">You are not in any tree yet.</p>
				{:else}
					<ul
						class="divide-y divide-stone-200 rounded-xl border border-stone-200 bg-white shadow-xs"
					>
						{#each trees as tree (tree.id)}
							<li class="p-4">
								<div role="group" aria-labelledby="tree-{tree.id}-name">
									<div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
										<h2>
											<a
												id="tree-{tree.id}-name"
												href={treePath(tree)}
												class="text-link text-sm font-semibold">{tree.name}</a
											>
											<span class="ml-2 text-xs font-normal text-stone-600 capitalize">
												{tree.role ?? ''}
											</span>
										</h2>
										{#if trees.length > 1}
											<label
												class="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-stone-700 coarse:min-h-11"
											>
												<input
													type="radio"
													name="default-tree"
													class="h-4 w-4"
													checked={tree.id === defaultTreeId}
													disabled={isSavingTree}
													onchange={() => void setDefault(tree.id, tree.name)}
												/>
												Default
											</label>
										{/if}
									</div>
									<div class="mt-3 grid gap-3 sm:grid-cols-3">
										<div>
											<label class="field-label" for="view-{tree.id}">Open in</label>
											<select
												id="view-{tree.id}"
												class="field-input coarse:min-h-11"
												value={tree.viewMode === LAYOUT_MODES.FLAT ? '' : (tree.viewMode ?? '')}
												disabled={isSavingTree}
												onchange={(event) =>
													void setViewMode(tree.id, tree.name, event.currentTarget.value)}
											>
												<option value="">Flat (the default)</option>
												{#each LAYOUT_MODE_VALUES.filter((m) => m !== LAYOUT_MODES.FLAT) as mode (mode)}
													<option value={mode}>{MODE_LABELS[mode]}</option>
												{/each}
											</select>
										</div>
										<div class="flex items-end gap-2">
											<div class="min-w-0 flex-1 [&_input]:sm:w-full">
												<PersonPicker
													treeId={tree.id}
													label="Start at"
													picked={homeName(tree.id)
														? { id: tree.homePersonId ?? '', name: homeName(tree.id)! }
														: null}
													emptyName="No preference"
													isInline
													onpick={(person) => void setHomePerson(tree.id, tree.name, person)}
												/>
											</div>
											{#if homeName(tree.id)}
												<button
													type="button"
													class={quietButton}
													disabled={isSavingTree}
													onclick={() => void setHomePerson(tree.id, tree.name, null)}
												>
													Clear<span class="sr-only"> start person</span>
												</button>
											{/if}
										</div>
										<div class="flex items-end gap-2">
											<div class="min-w-0 flex-1 [&_input]:sm:w-full">
												<PersonPicker
													treeId={tree.id}
													label="This is me"
													picked={selfName(tree.id)
														? { id: tree.selfPersonId ?? '', name: selfName(tree.id)! }
														: null}
													emptyName="Not linked"
													isInline
													onpick={(person) => void setSelfPerson(tree.id, tree.name, person)}
												/>
											</div>
											{#if selfName(tree.id)}
												<button
													type="button"
													class={quietButton}
													disabled={isSavingTree}
													onclick={() => void setSelfPerson(tree.id, tree.name, null)}
												>
													Clear<span class="sr-only"> this is me</span>
												</button>
											{/if}
										</div>
									</div>
								</div>
								<div class="mt-3 flex flex-wrap items-center justify-end gap-3">
									{#if soleOwnerIds.has(tree.id)}
										<p id="leave-note-{tree.id}" class="mr-auto text-xs text-stone-600">
											You are the only owner. Make someone else an owner before you leave.
										</p>
									{/if}
									<button
										type="button"
										class="{quietButton} coarse:min-h-11"
										disabled={isSavingTree || soleOwnerIds.has(tree.id)}
										aria-describedby={soleOwnerIds.has(tree.id)
											? `leave-note-${tree.id}`
											: undefined}
										onclick={() => (leavingTree = { id: tree.id, name: tree.name })}
									>
										Leave <span class="sr-only">{tree.name}</span>
									</button>
								</div>
							</li>
						{/each}
					</ul>
					{#if trees.length > 1 && defaultTreeId}
						<div>
							<button
								type="button"
								class={quietButton}
								disabled={isSavingTree}
								onclick={() => void setDefault(null, '')}
							>
								No default tree
							</button>
						</div>
					{/if}
				{/if}
				<p
					role="status"
					class="min-h-5 text-sm font-medium {treesMessage?.isError
						? 'text-red-800'
						: 'text-emerald-900'}"
				>
					{treesMessage?.text ?? ''}
				</p>
			</section>
		{:else if tab === 'appearance'}
			<section
				id="appearance-tab"
				aria-label="Appearance"
				class="flex max-w-3xl scroll-mt-24 flex-col gap-4"
			>
				<div class="flex flex-col gap-3">
					<h2 class="text-sm font-semibold text-stone-900">My colours</h2>
					<PaletteEditor
						idPrefix="mine"
						stored={settings.user}
						below={[settings.site]}
						inheritedName="the site default"
						onsave={saveMine}
					/>
				</div>
				<div class="flex flex-col gap-2">
					<label
						class="flex max-w-2xl cursor-pointer items-start justify-between gap-4 rounded-lg border border-stone-300 bg-white p-3 text-sm text-stone-800"
					>
						<span>
							<span class="font-semibold">Reduce animation</span>
							<span id="motion-hint" class="mt-0.5 block text-xs text-stone-600">
								Holds the tree still: no gliding between people, no spinning or drifting in the 3D
								views. If your device already asks for less motion, that applies whatever you choose
								here.
							</span>
						</span>
						<input
							type="checkbox"
							class="switch mt-0.5"
							checked={isMotionReduced}
							disabled={isSavingMotion}
							onchange={(event) => void saveMotion(event.currentTarget.checked)}
							aria-describedby="motion-hint motion-status"
						/>
					</label>
					<p
						id="motion-status"
						role="status"
						class="min-h-5 text-sm font-medium {motion?.isError
							? 'text-red-800'
							: 'text-emerald-900'}"
					>
						{motion?.text ?? ''}
					</p>
				</div>
			</section>
		{:else}
			<section
				id="leave-tab"
				aria-label="Leave Epoch"
				class="flex max-w-3xl scroll-mt-24 flex-col gap-2"
			>
				<p class="text-sm text-stone-600">
					Remove yourself from every tree. You cannot undo this yourself; a tree owner would have to
					invite you back.
				</p>
				<!-- Shown before the dialog, so nobody opens it only to learn they cannot leave yet. -->
				{#if data.leave.isInstallOwner}
					<p class="text-sm text-stone-700" data-testid="leave-blocker">
						You run this Epoch, so you cannot leave it.
					</p>
				{:else if data.leave.soleOwnerTrees.length > 0}
					<div class="text-sm text-stone-700" data-testid="leave-blocker">
						<p>First give each of these trees another owner:</p>
						<ul class="mt-1 list-disc pl-5">
							{#each data.leave.soleOwnerTrees as tree (tree.id)}
								<li><a href="{treePath(tree)}/members" class="text-link">{tree.name}</a></li>
							{/each}
						</ul>
					</div>
				{/if}
				<div class="flex flex-wrap gap-2">
					<button
						type="button"
						disabled={data.leave.isInstallOwner || data.leave.soleOwnerTrees.length > 0}
						class="inline-flex min-h-9 cursor-pointer items-center rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-semibold text-red-700 shadow-xs focus-ring transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 coarse:min-h-11"
						onclick={() => {
							leaveError = null;
							isLeaveOpen = true;
						}}
					>
						Leave Epoch
					</button>
				</div>
			</section>
		{/if}
	</div>
</div>

<BaseModal
	isOpen={leavingTree !== null}
	title={`Leave ${leavingTree?.name ?? 'this tree'}?`}
	onclose={() => (leavingTree = null)}
>
	<div class="space-y-4 text-sm text-stone-700">
		<p>
			You will lose access to this tree. Your favourites and recent people in it are removed, and
			tasks assigned to you there become unassigned. An owner or manager can invite you back.
		</p>
		<div class="flex justify-end gap-2 border-t border-stone-200 pt-3">
			<button type="button" class={quietButton} onclick={() => (leavingTree = null)}>Cancel</button>
			<button
				type="button"
				class="inline-flex min-h-9 cursor-pointer items-center justify-center rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-600 coarse:min-h-11"
				onclick={confirmLeave}>Leave tree</button
			>
		</div>
	</div>
</BaseModal>

<LeaveEpochDialog
	isOpen={isLeaveOpen}
	email={profile.email}
	blockers={data.leave}
	{isLeaving}
	error={leaveError}
	onclose={() => (isLeaveOpen = false)}
	onleave={leave}
/>
