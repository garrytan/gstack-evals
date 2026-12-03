# Copyright (c) Replicate, Inc. (Apache-2.0)
# Adapted for source-tree execution without editable dist-info metadata.
from importlib.metadata import PackageNotFoundError, version

try:
    __version__ = version(__package__ if __package__ is not None else "replicate")
except PackageNotFoundError:
    __version__ = "1.0.7"
