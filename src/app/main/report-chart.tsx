/** The app's goal chart as static markup for study reports (bundled by esbuild; scripts run without it). */
import { renderToStaticMarkup } from "react-dom/server";
import { GoalChart } from "../renderer/GoalChart.tsx";
import { bestRun } from "../../engine/optimize.ts";
import type { Study } from "../../engine/study.ts";

export function studyChartMarkup(study: Study): string | undefined {
	if (!study.goals?.limits.length) return undefined;
	return renderToStaticMarkup(<GoalChart study={study} best={bestRun(study.goals, study)?.variant} />);
}
