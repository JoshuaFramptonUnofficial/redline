import { useEffect, useState } from "react";
import { ChevronLeft } from "lucide-react";
import type { NewsPost } from "@/catalogue/types";
import { IconButton } from "@/parts/controls";
import { resolvePictureUrl } from "@/screens/browse";
import { formatShortDate } from "@/screens/mod-page";

export interface NewsPageProps {
  post: NewsPost;
  onBack: () => void;
}

export function NewsPage({ post, onBack }: NewsPageProps) {
  const [trackedPostId, setTrackedPostId] = useState(post.id);
  const [pictureFailed, setPictureFailed] = useState(false);

  if (trackedPostId !== post.id) {
    setTrackedPostId(post.id);
    setPictureFailed(false);
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;

      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
        if (
          target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')
        ) {
          return;
        }
      }

      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }

      event.preventDefault();
      onBack();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onBack]);

  const pictureSrc = resolvePictureUrl(post.picture ?? undefined);
  const showPicture = pictureSrc.length > 0 && !pictureFailed;

  return (
    <div className="mx-auto flex w-full max-w-[780px] flex-col gap-6 pt-3 pb-16">
      <article className="flex flex-col gap-6 rounded-2xl border border-line bg-card p-6">
        <header className="flex items-start gap-3">
          <IconButton
            icon={ChevronLeft}
            label="Back"
            onClick={onBack}
            className="mt-0.5 shrink-0"
          />

          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <h1 className="headline text-[32px] leading-none text-text md:text-page-title">
              {post.title}
            </h1>
            <span className="numeral text-small text-second">
              {formatShortDate(post.date)}
            </span>
          </div>
        </header>

        {showPicture && (
          <div className="aspect-video w-full overflow-hidden rounded-2xl border border-line bg-window">
            <img
              src={pictureSrc}
              alt=""
              draggable={false}
              onError={() => setPictureFailed(true)}
              className="size-full object-cover select-none"
            />
          </div>
        )}

        <p className="max-w-[720px] whitespace-pre-line text-body leading-[21px] text-text select-text">
          {post.body}
        </p>
      </article>
    </div>
  );
}
