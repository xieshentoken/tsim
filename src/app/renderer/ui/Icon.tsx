import type { ReactNode } from "react";

const paths = {
	settings: <><path d="m9 2-.5 3a8 8 0 0 0-2 1L3.7 5l-2 3.5L4 10a8 8 0 0 0 0 4l-2.3 1.5 2 3.5 2.8-1a8 8 0 0 0 2 1l.5 3h6l.5-3a8 8 0 0 0 2-1l2.8 1 2-3.5L20 14a8 8 0 0 0 0-4l2.3-1.5-2-3.5-2.8 1a8 8 0 0 0-2-1L15 2H9Z" /><circle cx="12" cy="12" r="3" /></>,
	upload: <><path d="M12 15V3m-4 4 4-4 4 4M4 14v6h16v-6" /></>,
	project: <><path d="M3 6h7l2 2h9v12H3zM3 6V4h7l2 2" /></>,
	materials: <><path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5" /></>,
	book: <><path d="M12 5c-3-2-6-2-10-1v15c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-1-10 1v15" /></>,
	send: <><path d="m3 3 19 9-19 9 4-9-4-9Zm4 9h15" /></>,
	stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
	close: <path d="m6 6 12 12M6 18 18 6" />,
	panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
	reset: <><path d="M4 11a8 8 0 1 1 2 7M4 4v7h7" /></>,
	check: <path d="m5 12 4 4L19 6" />,
	warning: <><path d="m12 3 10 18H2L12 3Z" /><path d="M12 9v5m0 3v1" /></>,
	cube: <><path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 10v10M3 7l9 5 9-5M7.5 4.5l9 5" /></>,
	workflow: <><rect x="3" y="3" width="6" height="6" rx="1" /><rect x="15" y="15" width="6" height="6" rx="1" /><path d="M9 6h6a3 3 0 0 1 3 3v6m-3-3 3 3 3-3" /></>,
	crosshair: <><circle cx="12" cy="12" r="6" /><path d="M12 2v5m0 10v5M2 12h5m10 0h5" /></>,
	eye: <><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z" /><circle cx="12" cy="12" r="2.5" /></>,
	temperature: <><path d="M9 14V5a3 3 0 0 1 6 0v9a5 5 0 1 1-6 0Z" /><path d="M12 7v11" /><circle cx="12" cy="18" r="1" /></>,
	pressure: <><path d="M4 18a9 9 0 1 1 16 0M12 14l5-7" /><circle cx="12" cy="14" r="1.5" /></>,
	activity: <path d="M2 12h4l3-8 6 16 3-8h4" />,
	chevron: <path d="m8 4 8 8-8 8" />,
	sun: <><circle cx="12" cy="12" r="4" /><path d="M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2" /></>,
	moon: <path d="M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z" />,
	fit: <><path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6" /></>,
	perspective: <><path d="M3 3l14 4v10L3 21zM17 7l4-1v12l-4-1" /></>,
	orthographic: <><rect x="3" y="8" width="13" height="13" rx="1" /><path d="m3 8 5-5h13v13l-5 5M16 8l5-5" /></>,
	pan: <path d="M12 2v20M2 12h20M9 5l3-3 3 3m-6 14 3 3 3-3M5 9l-3 3 3 3m14-6 3 3-3 3" />,
	edit: <><path d="m15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-4-4L5 15l-1 5Z" /></>,
	archive: <><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v12h14V8M10 12h4" /></>,
	trash: <path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />,
	search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></>,
	layoutSingle: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16m0-6h12" /></>,
	layoutThree: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 13h18M9 4v9m6-9v9m-3 0v7" /></>,
	plus: <path d="M12 5v14M5 12h14" />,
	minus: <path d="M5 12h14" />,
	bookmark: <path d="M6 3h12v18l-6-4-6 4V3Z" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
	return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}
