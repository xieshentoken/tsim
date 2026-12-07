"""Run the standalone, explicitly approximate local CAD-ray experiment."""
from pathlib import Path
import runpy

if __name__ == '__main__':
    runpy.run_path(str(Path(__file__).resolve().parents[2]/'src/engine/cad/local_junction_approximation.py'), run_name='__main__')
