/** A file path that wraps at its slashes, so a folder name is only cut when it is wider than the line. */
export function PathText({ path }: { path: string }) {
  const pieces = path.match(/[^\\/]*[\\/]+|[^\\/]+$/g) ?? [path];
  return (
    <>
      {pieces.map((piece, index) => (
        <span key={index} className="inline-block max-w-full wrap-anywhere">
          {piece}
        </span>
      ))}
    </>
  );
}
