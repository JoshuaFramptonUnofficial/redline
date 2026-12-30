import { CopyLine } from "./copy-line";

/** How to leave folders out of Windows Defender's scans without Redline. */
export function ExceptionByHand({ folders }: { folders: readonly string[] }) {
  return (
    <div className="flex flex-col gap-2 text-small text-second">
      <p>
        With Windows Defender you can add it yourself: open Windows Security, Virus &amp; threat
        protection, Manage settings, Add or remove exclusions, Add an exclusion, Folder, and pick{" "}
        {folders.length === 1 ? "this folder." : "this folder. Do the same for each folder below."}
      </p>
      {folders.map((folder) => (
        <CopyLine key={folder} label="Folder" value={folder} />
      ))}
    </div>
  );
}
