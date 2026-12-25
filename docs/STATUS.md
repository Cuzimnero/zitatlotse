# Test status — 0.37.12

**Experimental release**

- All **217 Python test methods** and **four JavaScript test programs** passed. The release XPI was checked against the tested source files.
- The candidate XPI ran in an isolated Zotero 11.0 profile. A simulated mouse press reached Settings during the opening fade. Twelve rapid switches between AI Search, Connections and Settings passed.
- The Windows provisioning test covered fresh setup, runtime checksum verification, service shutdown and restart after simulated process loss. The test database was preserved.
- ChatGPT tests use simulated responses to cover account storage, model selection, streaming tool calls and usage reporting.

The UI previews use synthetic library data.

[Acceleration details](PERFORMANCE-EXPERIMENT.md) · [Repeat the tests](TESTING.md) · [Per-test catalogue](TESTPLAN.de.md) · [Project](../README.md)
