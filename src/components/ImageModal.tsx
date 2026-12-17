import { type MouseEvent, useEffect, useRef, useState } from "react";

interface ImageModalProps {
    src?: string;
    alt?: string;
    caption?: string;
    onClose: () => void;
    /**
     * Optional actions rendered under the caption.
     *
     * WHY A SLOT RATHER THAN A `onRemove` PROP: the modal is shared by /gallery
     * (which offers hide/restore to officers) and Meet the Team (which offers
     * nothing). A generic slot keeps the "who may do this and what it means"
     * decision in the page that owns it, instead of growing a permission-shaped
     * prop the modal itself cannot evaluate.
     */
    actions?: React.ReactNode;
}

export default function ImageModal({ src, alt, caption, onClose, actions }: ImageModalProps) {
    const closeBtnRef = useRef<HTMLButtonElement>(null);
    const lastActiveRef = useRef<HTMLElement | null>(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const [isOpen, setIsOpen] = useState(false);
    const [mounted, setMounted] = useState(false);

    // Mount/unmount with a delay to allow the close transition to play
    useEffect(() => {
        if (src) {
            setMounted(true);
            // Defer is-open to next frame so the enter plays
            const raf = requestAnimationFrame(() => setIsOpen(true));
            return () => cancelAnimationFrame(raf);
        }
        setIsOpen(false);
        if (mounted) {
            const t = setTimeout(() => setMounted(false), 200);
            return () => clearTimeout(t);
        }
    }, [src, mounted]);

    // Focus management + keyboard handling (active only while open)
    useEffect(() => {
        if (!src) return;

        lastActiveRef.current = document.activeElement as HTMLElement | null;
        closeBtnRef.current?.focus();

        const handleKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") onCloseRef.current();
        };
        document.addEventListener("keydown", handleKey);

        return () => {
            document.removeEventListener("keydown", handleKey);
            lastActiveRef.current?.focus?.();
        };
    }, [src]);

    if (!mounted) return null;

    const handleBackdropClick = (e: MouseEvent<HTMLDivElement>) => {
        if (e.target === e.currentTarget) onClose();
    };

    return (
        <div
            className={`image-modal${isOpen ? " is-open" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-label="Image preview"
            onClick={handleBackdropClick}
            onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) onClose();
            }}
        >
            <div className="relative max-h-[85vh] max-w-[90vw]">
                <button
                    type="button"
                    className="absolute -top-10 right-0 cursor-pointer border-0 bg-transparent text-3xl leading-none text-white"
                    aria-label="Close preview"
                    onClick={onClose}
                    ref={closeBtnRef}
                >
                    &times;
                </button>
                <img className="max-h-[85vh] w-full rounded-lg object-contain" src={src} alt={alt} />
                {caption && <p className="mt-3 text-center text-base leading-relaxed text-white/85">{caption}</p>}
                {/* Rendered only when the page supplies actions, so the Meet the
                    Team lightbox is unchanged. */}
                {actions && <div className="image-modal__actions">{actions}</div>}
            </div>
        </div>
    );
}
