This directory generates the serial diagnostic solver `reviewGridChtMultiRegionSimpleFoam` from an installed official OpenFOAM v2512 source tree. It preserves the upstream steady CHT equations, gravity, turbulence selection, fvDOM and solid coupling. Its GPL overlay gives each native fluid component without a fixed-pressure boundary its own pressure reference, and applies the upstream closed-volume mass correction separately to components with closed boundary flux. It refreshes EOS density after correcting absolute pressure.

Inside the OpenFOAM environment:

```sh
python3 build-component-cht.py --openfoam-root "$WM_PROJECT_DIR" --output /tmp/review-cht --build
/tmp/review-cht/bin/reviewGridChtMultiRegionSimpleFoam -case /path/to/review-case
```

The output directory must be new and have no spaces. Python uses its standard library; compilation requires the official v2512 development environment and `wmake`. The generated build includes the upstream GPL license, source and hashes. Installed sources remain unchanged. Package both `build-component-cht.py` and `componentPressure.H` together.

The executable rejects parallel execution. It writes native component counts, initial masses and pressure-reference cells to `reviewGridComponents/<fluid>.json`, and per-iteration thermodynamic/transport masses to `<fluid>-mass.csv`. Inspect per-component mass errors alongside ordinary residual and energy balances. The native regression uses perfect-gas air, a conducting solid, nonzero gravity and fvDOM; other equations of state require their own numerical validation.

Run `scripts/test-review-grid-component-cht.py --runtime-build /tmp/review-cht --output /tmp/fresh-regression` inside the OpenFOAM shell, with the project's NumPy environment. It compares disconnected fluids to equivalent separate fluid regions using the unmodified official solver.

Connected components describe the supplied mesh. They do not certify original CAD sealing, material ownership, contact laws or engineering acceptance.
