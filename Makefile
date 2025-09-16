# ===== config =====
EMBED_DIR := embed/v1
SRC_JS    := $(EMBED_DIR)/embed_block_1.js
MIN_JS    := $(EMBED_DIR)/embed_block_1.min.js

# ===== helpers =====
define assert-var
	@if [ -z "$($(1))" ]; then \
	  echo "ERROR: missing required variable: $(1)"; \
	  echo "Usage: make $(2) $(1)=..."; \
	  exit 1; \
	fi
endef

.PHONY: minify commit tag push release cdn-test raw-test cdn-purge

minify:
	@command -v npx >/dev/null 2>&1 || { echo "ERROR: npx not found"; exit 1; }
	@test -f "$(SRC_JS)" || { echo "ERROR: source JS missing: $(SRC_JS)"; exit 1; }
	@npx terser "$(SRC_JS)" -c -m -o "$(MIN_JS)"
	@echo "✓ Minified -> $(MIN_JS)"

commit:
	$(call assert-var,msg,commit)
	@git add -A
	@git commit -m "$(msg)" || true
	@echo "✓ Commit done"

tag:
	$(call assert-var,v,tag)
	@git tag -a v$(v) -m "embed release v$(v)" || { echo "Tag might already exist, continuing..."; true; }
	@echo "✓ Tagged v$(v)"

push:
	@git push origin main
	@git push origin --tags
	@echo "✓ Pushed main + tags"

release: minify commit tag push
	@echo "✓ Release v$(v) completed"

# Compute REPO_SLUG in-shell each time (works for SSH or HTTPS remotes)
define mkslug
url=$$(git config --get remote.origin.url); \
url=$${url%.git}; \
url=$${url#git@github.com:}; \
url=$${url#https://github.com/}; \
echo $$url
endef

cdn-test:
	$(call assert-var,v,cdn-test)
	@slug="$$( { $(mkslug) ; } )"; \
	echo "jsDelivr URL:"; \
	echo "https://cdn.jsdelivr.net/gh/$$slug@v$(v)/$(MIN_JS)"; \
	curl -I "https://cdn.jsdelivr.net/gh/$$slug@v$(v)/$(MIN_JS)"

raw-test:
	$(call assert-var,v,raw-test)
	@slug="$$( { $(mkslug) ; } )"; \
	echo "RAW URL:"; \
	echo "https://raw.githubusercontent.com/$$slug/v$(v)/$(MIN_JS)"; \
	curl -I "https://raw.githubusercontent.com/$$slug/v$(v)/$(MIN_JS)"

cdn-purge:
	$(call assert-var,v,cdn-purge)
	@slug="$$( { $(mkslug) ; } )"; \
	echo "Purging jsDelivr…"; \
	curl -s "https://purge.jsdelivr.net/gh/$$slug@v$(v)/$(MIN_JS)" | sed 's/.*/  &/' ; \
	sleep 1 ; \
	curl -I "https://cdn.jsdelivr.net/gh/$$slug@v$(v)/$(MIN_JS)"