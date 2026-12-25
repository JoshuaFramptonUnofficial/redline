// The editors that stand where the mod page shows the same thing.
import { useState } from "react";
import { ArrowLeft, ArrowRight, ImageOff, ImagePlus, Trash2, X } from "lucide-react";
import type { CreatorBuild, CreatorMod } from "@/bridge/creator";
import {
  addBrokenBuild,
  brokenBuildRows,
  isBrokenOn,
  removeBrokenBuild,
  setAndNewer,
} from "@/catalogue/broken-builds";
import {
  Chips,
  Field,
  IconButton,
  Segmented,
  Select,
  TextArea,
  TextField,
  type SelectOption,
} from "@/parts/controls";
import { resolvePictureUrl } from "@/screens/browse";
import { formatShortDate } from "@/screens/mod-page/format";
import {
  type DraftPicture,
  type DraftProblems,
  type ModDraft,
  type VersionDraft,
  LICENSE_PRESETS,
  MAX_LICENSE,
  MAX_PICTURES,
  MAX_TITLE,
  categoryOptions,
  movePicture,
} from "./edit-draft";

export interface EditFieldsProps {
  mod: CreatorMod;
  draft: ModDraft;
  problems: DraftProblems;
  disabled: boolean;
  onChange: (patch: Partial<ModDraft>) => void;
}

/** In place of the title and the line under it. */
export function EditHeader({ mod, draft, problems, disabled, onChange }: EditFieldsProps) {
  const cooldown = mod.updatedLabelCooldownUntil;
  const waits =
    cooldown !== null && !draft.updated && new Date(cooldown).getTime() > Date.now()
      ? cooldown
      : null;
  const labels = [
    { id: "testing", label: "Testing" },
    ...(waits ? [] : [{ id: "updated", label: "Updated" }]),
  ];
  return (
    <div className="flex w-full min-w-0 flex-col gap-4">
      <Field label="Title" required htmlFor="edit-title" error={problems.title}>
        <TextField
          id="edit-title"
          value={draft.title}
          onChange={(title) => onChange({ title })}
          maxLength={MAX_TITLE}
          disabled={disabled}
          className="headline text-section md:text-[32px] [&_input]:h-14"
        />
      </Field>
      <div className="grid gap-4 md:grid-cols-2">
        {mod.kind === "mod" || mod.kind === "pack" ? (
          <Field label="Category" required>
            <Select
              label="Category"
              options={categoryOptions(draft.category)}
              value={draft.category}
              onChange={(category) => onChange({ category })}
            />
          </Field>
        ) : null}
        <Field label="Labels">
          <div className="flex flex-col gap-1.5">
            <Chips
              label="Labels"
              options={labels}
              value={labels
                .map((option) => option.id)
                .filter((id) => (id === "testing" ? draft.testing : draft.updated))}
              onChange={(ids) =>
                onChange({
                  testing: ids.includes("testing"),
                  ...(waits ? {} : { updated: ids.includes("updated") }),
                })
              }
            />
            {waits ? (
              <span className="text-small text-second">
                You can use Updated again on {formatShortDate(waits)}.
              </span>
            ) : null}
          </div>
        </Field>
      </div>
      <Field label="Source code link" htmlFor="edit-source" error={problems.sourceUrl}>
        <TextField
          id="edit-source"
          value={draft.sourceUrl}
          onChange={(sourceUrl) => onChange({ sourceUrl })}
          placeholder="https://github.com/you/your-mod"
          disabled={disabled}
        />
      </Field>
    </div>
  );
}

function pictureSource(picture: DraftPicture): string {
  if (picture.preview?.startsWith("data:")) return picture.preview;
  return resolvePictureUrl(picture.preview ?? picture.key);
}

/** In place of the gallery. */
export function EditPictures({
  draft,
  problems,
  disabled,
  adding,
  onAdd,
  onChange,
}: EditFieldsProps & { adding: boolean; onAdd: () => void }) {
  const { pictures } = draft;
  const full = pictures.length >= MAX_PICTURES;
  return (
    <section
      aria-label="Pictures and video"
      className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-5"
    >
      <Field label={`Pictures, ${pictures.length} of ${MAX_PICTURES}`} error={problems.pictures}>
        <ul className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-4">
          {pictures.map((picture, index) => (
            <PictureTile
              key={picture.key}
              picture={picture}
              index={index}
              last={index === pictures.length - 1}
              disabled={disabled}
              onMove={(by) => onChange({ pictures: movePicture(pictures, index, by) })}
              onRemove={() => onChange({ pictures: pictures.filter((_, at) => at !== index) })}
            />
          ))}
          {full ? null : (
            <li>
              <button
                type="button"
                onClick={onAdd}
                disabled={disabled || adding}
                className="flex aspect-video w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line bg-raised/40 text-second transition-colors duration-(--time-state) hover:border-second hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text disabled:pointer-events-none disabled:opacity-45"
              >
                <ImagePlus className="size-5" aria-hidden="true" />
                <span className="text-small">{adding ? "Adding…" : "Add pictures"}</span>
              </button>
            </li>
          )}
        </ul>
      </Field>
      <Field label="YouTube video" htmlFor="edit-video" error={problems.videoLink}>
        <TextField
          id="edit-video"
          value={draft.videoLink}
          onChange={(videoLink) => onChange({ videoLink })}
          placeholder="https://youtu.be/…"
          disabled={disabled}
        />
      </Field>
      <p className="text-small text-second">
        Only pictures and videos you made or may show. PNG, JPEG or WebP, up to 15 MB each.
      </p>
    </section>
  );
}

function PictureTile({
  picture,
  index,
  last,
  disabled,
  onMove,
  onRemove,
}: {
  picture: DraftPicture;
  index: number;
  last: boolean;
  disabled: boolean;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const source = pictureSource(picture);
  const name = `picture ${index + 1}`;
  return (
    <li className="flex flex-col gap-1">
      <div className="relative aspect-video overflow-hidden rounded-lg border border-line bg-window">
        {failed || !source ? (
          <span className="flex size-full items-center justify-center text-second">
            <ImageOff className="size-5" aria-hidden="true" />
            <span className="sr-only">No picture</span>
          </span>
        ) : (
          <img
            src={source}
            alt={`Picture ${index + 1}`}
            draggable={false}
            onError={() => setFailed(true)}
            className="size-full object-cover select-none"
          />
        )}
        {index === 0 ? (
          <span className="absolute bottom-1.5 left-1.5 rounded-md bg-window/85 px-1.5 py-0.5 text-small text-text">
            Cover
          </span>
        ) : null}
      </div>
      <div className="flex items-center justify-between">
        <div className="flex">
          <IconButton
            icon={ArrowLeft}
            label={`Move ${name} forward`}
            disabled={disabled || index === 0}
            onClick={() => onMove(-1)}
          />
          <IconButton
            icon={ArrowRight}
            label={`Move ${name} back`}
            disabled={disabled || last}
            onClick={() => onMove(1)}
          />
        </div>
        <IconButton icon={Trash2} label={`Remove ${name}`} disabled={disabled} onClick={onRemove} />
      </div>
    </li>
  );
}

const NO_LICENSE = "none";
const OTHER_LICENSE = "other";
const LICENSE_OPTIONS: SelectOption[] = [
  { id: NO_LICENSE, label: "None" },
  ...LICENSE_PRESETS.map((name) => ({ id: name, label: name })),
  { id: OTHER_LICENSE, label: "Other" },
];

/** In place of the About tab's text and details. */
export function EditAbout({
  mod,
  draft,
  problems,
  disabled,
  canSetDonation,
  onChange,
}: EditFieldsProps & { canSetDonation: boolean }) {
  const preset = LICENSE_PRESETS.some((name) => name === draft.license);
  const [other, setOther] = useState(draft.license !== "" && !preset);
  const chosen = other ? OTHER_LICENSE : preset ? draft.license : NO_LICENSE;
  return (
    <div className="flex max-w-[720px] flex-col gap-5">
      <Field label="Description" required htmlFor="edit-description" error={problems.description}>
        <TextArea
          id="edit-description"
          value={draft.description}
          onChange={(description) => onChange({ description })}
          rows={12}
          disabled={disabled}
        />
      </Field>
      <Field label="License" error={problems.license}>
        <div className="flex flex-col gap-2">
          <Select
            label="License"
            options={LICENSE_OPTIONS}
            value={chosen}
            onChange={(id) => {
              setOther(id === OTHER_LICENSE);
              onChange({ license: id === NO_LICENSE || id === OTHER_LICENSE ? "" : id });
            }}
          />
          {other ? (
            <TextField
              value={draft.license}
              onChange={(license) => onChange({ license })}
              maxLength={MAX_LICENSE}
              aria-label="Name of the license"
              placeholder="Name of the license"
              disabled={disabled}
            />
          ) : null}
        </div>
      </Field>
      {canSetDonation || mod.donationLink ? (
        <Field label="Donation link" htmlFor="edit-donation" error={problems.donationLink}>
          <TextField
            id="edit-donation"
            value={draft.donationLink}
            onChange={(donationLink) => onChange({ donationLink })}
            placeholder="https://"
            disabled={disabled}
          />
        </Field>
      ) : null}
    </div>
  );
}

export interface EditVersionProps {
  version: string;
  draft: VersionDraft;
  disabled: boolean;
  onChange: (patch: Partial<VersionDraft>) => void;
}

/** In place of one version's notes. */
export function EditNotes({
  version,
  draft,
  disabled,
  problem,
  onChange,
}: EditVersionProps & { problem: string | undefined }) {
  const id = `edit-notes-${version}`;
  return (
    <Field label={`Notes of ${version}`} htmlFor={id} error={problem}>
      <TextArea
        id={id}
        value={draft.notes}
        onChange={(notes) => onChange({ notes })}
        rows={4}
        disabled={disabled}
      />
    </Field>
  );
}

export function buildOptions(builds: readonly CreatorBuild[], current: number): SelectOption[] {
  const options = builds.map(({ build, latest }) => ({
    id: String(build),
    label: latest ? `${build} (newest)` : String(build),
  }));
  return options.some((option) => option.id === String(current)) || current <= 0
    ? options
    : [...options, { id: String(current), label: String(current) }];
}

const SCOPES = [
  { id: "newer", label: "And newer" },
  { id: "only", label: "Only this build" },
];

/** Under one line of the version history: the build it was made for, and where it breaks. */
export function EditVersionBuilds({
  version,
  draft,
  builds,
  onChange,
}: Omit<EditVersionProps, "disabled"> & { builds: readonly CreatorBuild[] }) {
  const broken = brokenBuildRows(draft);
  const free = buildOptions(
    builds.filter(({ build }) => !isBrokenOn(draft, build)),
    0,
  );
  return (
    <div className="grid w-full gap-4 border-t border-line pt-3 md:grid-cols-[14rem_minmax(0,1fr)]">
      <Field label="Made for game build">
        <Select
          label={`Game build of ${version}`}
          options={buildOptions(builds, draft.gameBuild)}
          value={String(draft.gameBuild)}
          onChange={(id) => onChange({ gameBuild: Number(id) })}
        />
      </Field>
      <Field label="Not working on">
        <div className="flex flex-col gap-2">
          {free.length > 0 ? (
            <Select
              label={`Add a build ${version} does not work on`}
              options={free}
              value={null}
              onChange={(id) => onChange(addBrokenBuild(draft, Number(id)))}
              placeholder={broken.length === 0 ? "Works on every build" : "Add another build"}
            />
          ) : null}
          {broken.map(({ build, andNewer }) => (
            <div
              key={build}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-line py-1 pr-1 pl-3"
            >
              <span className="min-w-0 flex-1 text-text tabular-nums">{build}</span>
              <Segmented
                label={`Builds after ${build}`}
                options={SCOPES}
                value={andNewer ? "newer" : "only"}
                onChange={(id) => onChange(setAndNewer(draft, build, id === "newer"))}
              />
              <IconButton
                icon={X}
                label={`Remove ${build}`}
                onClick={() => onChange(removeBrokenBuild(draft, build))}
              />
            </div>
          ))}
        </div>
      </Field>
    </div>
  );
}
