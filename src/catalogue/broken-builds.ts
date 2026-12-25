/** The game builds a version does not work on: single ones, and one build with every newer one. */
export interface BrokenBuilds {
  notWorkingOn: number[];
  notWorkingFrom?: number | null;
}

export interface BrokenBuildRow {
  build: number;
  andNewer: boolean;
}

const ascending = (a: number, b: number) => a - b;

/** `notWorkingFrom` counts for a build the mods list does not know yet, too. */
export function isBrokenOn(marks: BrokenBuilds, build: number): boolean {
  const from = marks.notWorkingFrom ?? null;
  return marks.notWorkingOn.includes(build) || (from !== null && build >= from);
}

/** One row per mark, the newest build first. */
export function brokenBuildRows(marks: BrokenBuilds): BrokenBuildRow[] {
  const from = marks.notWorkingFrom ?? null;
  const single = [...marks.notWorkingOn]
    .sort(ascending)
    .reverse()
    .map((build) => ({ build, andNewer: false }));
  return from === null ? single : [{ build: from, andNewer: true }, ...single];
}

/** A picked build counts with every newer one, unless a later build already does. */
export function addBrokenBuild(marks: BrokenBuilds, build: number): Required<BrokenBuilds> {
  return setAndNewer(marks, build, (marks.notWorkingFrom ?? null) === null);
}

export function setAndNewer(
  marks: BrokenBuilds,
  build: number,
  andNewer: boolean,
): Required<BrokenBuilds> {
  const from = marks.notWorkingFrom ?? null;
  if (andNewer) {
    return {
      notWorkingOn: marks.notWorkingOn.filter((item) => item < build),
      notWorkingFrom: build,
    };
  }
  return {
    notWorkingOn: [...new Set([...marks.notWorkingOn, build])].sort(ascending),
    notWorkingFrom: from === build ? null : from,
  };
}

export function removeBrokenBuild(marks: BrokenBuilds, build: number): Required<BrokenBuilds> {
  const from = marks.notWorkingFrom ?? null;
  return {
    notWorkingOn: marks.notWorkingOn.filter((item) => item !== build),
    notWorkingFrom: from === build ? null : from,
  };
}

/** "28593306 and newer, 27174492"; empty when nothing is marked. */
export function brokenBuildsText(marks: BrokenBuilds): string {
  return brokenBuildRows(marks)
    .map(({ build, andNewer }) => (andNewer ? `${build} and newer` : String(build)))
    .join(", ");
}
