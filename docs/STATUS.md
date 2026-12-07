# Test status — 0.33.1

**7 December 2026 · Experimental release**

- All **182 Python test methods** and **four JavaScript test programs** passed.
- The release XPI passed integrity/source checks, isolated Windows setup without external Python, restart after full test-process loss, and database preservation.
- ChatGPT tests cover the local browser callback, account storage and refresh, model selection, streaming tool calls, usage reporting and quota errors using simulated OpenAI responses.
- The connection view test covers both OpenAI entries after reopening the window and verifies that signing out removes the plan entry.
- The one-line quick chat was opened in Zotero 10 using a separate demo library.

Live ChatGPT sign-in, a full Windows reboot and broader retrieval benchmarks remain to be tested. The current UI previews use synthetic library data.

[Acceleration details](PERFORMANCE-EXPERIMENT.md) · [Repeat the tests](TESTING.md) · [Per-test catalogue](TESTPLAN.de.md) · [Project](../README.md)
