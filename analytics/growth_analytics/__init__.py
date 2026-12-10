"""Statistical analysis for Intelligence & Growth."""

import os

if os.name == "nt":
    runtime_directory = os.environ.get("ANALYTICS_WINDOWS_DLL_DIRECTORY")
    if runtime_directory:
        # CPython uses a separate DLL search path for compiled extensions.
        _runtime_dll_directory = os.add_dll_directory(runtime_directory)
