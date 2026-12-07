/** Guided setup choices. These describe a request; they never edit a simulation spec. */
export const COOLING_SCENARIOS = [
	{
		id: "conduction", label: "Solid conduction", summary: "Heat paths or effective conductivity through solid parts.",
		needs: "The solid regions, conduction direction, reference length and area, heat load, and hot/cold boundary conditions.",
		physics: "Effective conductivity k_eff characterizes the chosen solid conduction problem. It does not predict actual cooling by liquid or air. For operating temperatures under cooling, choose a fluid domain or a justified heat-transfer coefficient instead.",
		request: "Set up pure solid conduction. First confirm whether my target is effective conductivity k_eff, thermal resistance, or temperatures within the solid. For k_eff, confirm the direction, reference length and area, heat flow and temperature-difference definition. Distinguish body heat generation (total W), applied surface power (total W) and heat flux (W/m²). Do not infer the area of a CAD surface from its bounding box. Explain that this model does not predict actual liquid or air cooling; if that is my intended result, discuss the appropriate cooling scenario before changing anything.",
	},
	{
		id: "liquid", label: "Liquid cooling", summary: "Flow through a cold plate or around immersed parts.",
		needs: "A coolant volume, inlet and outlet, coolant properties, flow rate and heat load.",
		physics: "Choose a built-in coolant or a saved custom fluid. Temperature-dependent properties need a valid temperature range and source data.",
		request: "Set up liquid cooling. Check the coolant volume, inlet and outlet, flow rate, coolant temperature and heat load. Help me choose or configure the coolant, including temperature-dependent density, specific heat, conductivity and dynamic viscosity where data are available.",
	},
	{
		id: "forcedAir", label: "Forced air", summary: "Cooling driven by an imposed airflow.",
		needs: "An air volume, inlet air speed or flow rate, outlet, ambient temperature and heat load.",
		physics: "The solver computes the air flow and heat transfer. Inlet conditions represent the airflow; they do not model a rotating fan or a fan performance curve.",
		request: "Set up forced-air cooling with a computed air volume, inlet and outlet. Check the inlet air speed or flow rate, ambient temperature, heat load and laminar/turbulent regime. Explain how the prescribed airflow represents the fan or external flow.",
	},
	{
		id: "natural", label: "Natural convection", summary: "Still surroundings; heated air moves under gravity.",
		needs: "An air volume, ambient temperature, gravity direction and enclosure or open-boundary conditions.",
		physics: "Air motion is computed from buoyancy. Choose a closed ambient-temperature enclosure or an open surrounding domain; their boundaries affect the result.",
		request: "Set up natural convection in initially still air. Include a computed air volume and gravity. Help me choose between a closed enclosure with walls held at ambient temperature and an open surrounding domain, and check the domain size, ambient temperature, heat load and gravity direction.",
	},
	{
		id: "film", label: "Prescribed heat-transfer coefficient", summary: "A simpler boundary model using a known coefficient h.",
		needs: "The exposed solid faces, ambient temperature, heat-transfer coefficient h and heat load.",
		physics: "This applies h × (surface temperature − ambient temperature) at the boundary. It does not compute an air volume or airflow. State whether h already includes radiation.",
		request: "Set up cooling using a prescribed convective heat-transfer coefficient h on the exposed solid faces, without solving an air volume. Check the ambient temperature, the value and source of h, exposed faces and heat load. Clarify whether h already includes radiation so it is not counted twice.",
	},
] as const;

export type CoolingScenarioId = typeof COOLING_SCENARIOS[number]["id"];
export type RadiationChoice = "discuss" | "include" | "exclude";

export function coolingRequest(id: CoolingScenarioId, radiation: RadiationChoice): string {
	const scenario = COOLING_SCENARIOS.find((item) => item.id === id)!;
	const parts: string[] = [scenario.request];
	if (id === "natural" || id === "forcedAir") {
		parts.push(radiation === "include"
			? "Include thermal radiation using fvDOM; confirm the surface emissivities and surrounding temperatures."
			: radiation === "exclude"
				? "Exclude thermal radiation and explain the effect of this assumption."
				: "Discuss whether thermal radiation matters for these surfaces and temperatures before choosing the radiation setting.");
	}
	parts.push("Read the current setup first. Ask for missing inputs, explain the proposed changes and request my confirmation before generating or running a new case. Keep existing saved results.");
	return parts.join("\n\n");
}
