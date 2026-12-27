import { CopyLine } from "./copy-line";

/** How to leave a folder out of Windows Defender's scans without Redline. */
export function ExceptionByHand({ folder }: { folder: string }) {
  return (
    <div className="flex flex-col gap-2 text-small text-second">
      <p>
        With Windows Defender you can add it yourself: open Windows Security, Virus &amp; threat
        protection, Manage settings, Add or remove exclusions, Add an exclusion, Folder, and pick
        this folder.
      </p>
      <CopyLine label="Folder" value={folder} />
    </div>
  );
}
