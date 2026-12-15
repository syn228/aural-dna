import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]


def test_importing_app_does_not_import_ml_stack():
    code = (
        "import sys, app.main; "
        "heavy = [m for m in ('umap', 'sklearn', 'numba', 'pynndescent') if m in sys.modules]; "
        "assert not heavy, heavy"
    )
    subprocess.run([sys.executable, "-c", code], cwd=BACKEND, check=True)


def test_health(client):
    assert client.get("/health").json() == {"status": "ok", "app": "Aural DNA"}
