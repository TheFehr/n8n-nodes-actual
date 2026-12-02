#!/bin/bash
set -eo pipefail

# Load fnm so that `node` and `npm` are on PATH (non-interactive bash skips .bashrc)
if command -v fnm &>/dev/null; then
    eval "$(fnm env --shell bash)"
fi

ACTUAL_TEST_URL="http://localhost:5006"
ACTUAL_TEST_PASS="test-password"
PACKAGE_NAME="n8n-nodes-actual"

# EXIT trap for teardown
on_exit() {
    EXIT_CODE=$?
    set +e
    if [ $EXIT_CODE -ne 0 ]; then
        echo "Integration test failed with exit code $EXIT_CODE"
        if [ -f workflow_output.txt ]; then
            echo "--- Workflow Execution Output ---"
            cat workflow_output.txt
            echo "--------------------------------"
        fi
        echo "--- Actual Budget Logs ---"
        docker compose -f docker-compose.test.yml logs actual || true
        echo "--------------------------"
        echo "--- n8n Logs ---"
        docker compose -f docker-compose.test.yml logs n8n || true
        echo "----------------"
    fi
    echo "Cleaning up..."
    docker compose -f docker-compose.test.yml down -v || true
    rm -f workflow_output.txt tests/workflows/integration_test.json tests/workflows/integration_credentials_v3.json
    exit $EXIT_CODE
}
trap on_exit EXIT

# Build nodes
echo "Building nodes..."
npm run build

# Build the custom n8n test image (compiles better-sqlite3 for Alpine)
echo "Building n8n test image (this compiles native modules for Alpine — takes ~2 min on first run)..."
docker compose -f docker-compose.test.yml build n8n

# Spin up services
docker compose -f docker-compose.test.yml up -d

# Readiness loop helper
wait_for_service() {
    local name=$1
    local url=$2
    local max_attempts=30
    local attempt=1
    echo "Waiting for $name to start..."
    until [ $attempt -gt $max_attempts ]; do
        status=$(curl -s --connect-timeout 2 --max-time 5 -o /dev/null -w "%{http_code}" "$url" || echo "000")
        if [[ "$status" =~ ^2 ]]; then
            echo "$name is ready!"
            return 0
        fi
        sleep 1
        attempt=$((attempt+1))
    done
    echo "Error: $name did not start in time at $url (last status: $status)"
    docker compose -f docker-compose.test.yml logs "$name"
    return 1
}

wait_for_service "actual" "$ACTUAL_TEST_URL/account/needs-bootstrap"
wait_for_service "n8n" "http://localhost:5678/healthz"

# Bootstrap Actual Budget server (no-op if already done)
echo "Bootstrapping Actual Budget server..."
BOOTSTRAP_STATUS=$(curl -sf "$ACTUAL_TEST_URL/account/needs-bootstrap" \
    | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['bootstrapped'])")
if [ "$BOOTSTRAP_STATUS" = "False" ]; then
    curl -sf -X POST "$ACTUAL_TEST_URL/account/bootstrap" \
        -H "Content-Type: application/json" \
        -d "{\"password\":\"$ACTUAL_TEST_PASS\"}" > /dev/null
    echo "✓ Server bootstrapped"
else
    echo "✓ Server already bootstrapped"
fi

# Create test budget and account via @actual-app/api
echo "Setting up test budget and account..."
# tail -1 strips the @actual-app/api breadcrumb logs that go to stdout; JSON is always last line
SETUP_OUTPUT=$(ACTUAL_TEST_URL="$ACTUAL_TEST_URL" ACTUAL_TEST_PASS="$ACTUAL_TEST_PASS" \
    node scripts/setup-actual-budget.mjs | tail -1)

BUDGET_ID=$(echo "$SETUP_OUTPUT" | python3 -c "import json,sys; print(json.load(sys.stdin)['budgetId'])")
ACCOUNT_ID=$(echo "$SETUP_OUTPUT" | python3 -c "import json,sys; print(json.load(sys.stdin)['accountId'])")
CATEGORY_ID=$(echo "$SETUP_OUTPUT" | python3 -c "import json,sys; print(json.load(sys.stdin)['categoryId'])")
PAYEE_ID=$(echo "$SETUP_OUTPUT" | python3 -c "import json,sys; print(json.load(sys.stdin)['payeeId'])")
echo "✓ Budget ID: $BUDGET_ID"
echo "✓ Account ID: $ACCOUNT_ID"
echo "✓ Category ID: $CATEGORY_ID"
echo "✓ Payee ID: $PAYEE_ID"

# Create the END-TO-END ENCRYPTED test budget alongside the unencrypted one (issue #448)
echo "Setting up end-to-end encrypted test budget..."
ACTUAL_TEST_E2E_PASS="test-e2e-password"
E2EE_OUTPUT=$(ACTUAL_TEST_URL="$ACTUAL_TEST_URL" ACTUAL_TEST_PASS="$ACTUAL_TEST_PASS" \
    ACTUAL_TEST_E2E_PASS="$ACTUAL_TEST_E2E_PASS" \
    node scripts/setup-actual-encrypted-budget.mjs | tail -1)
E2EE_BUDGET_ID=$(echo "$E2EE_OUTPUT" | python3 -c "import json,sys; print(json.load(sys.stdin)['budgetId'])")
E2EE_ACCOUNT_ID=$(echo "$E2EE_OUTPUT" | python3 -c "import json,sys; print(json.load(sys.stdin)['accountId'])")
echo "✓ Encrypted Budget ID: $E2EE_BUDGET_ID"

# Create an API key scoped to the unencrypted budget (needs the server's file ID, not the sync ID)
echo "Creating API key..."
SESSION_TOKEN=$(curl -sf -X POST "$ACTUAL_TEST_URL/account/login" \
    -H "Content-Type: application/json" \
    -d "{\"loginMethod\":\"password\",\"password\":\"$ACTUAL_TEST_PASS\"}" \
    | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['token'])")
FILE_ID=$(curl -sf "$ACTUAL_TEST_URL/sync/list-user-files" -H "X-ACTUAL-TOKEN: $SESSION_TOKEN" \
    | python3 -c "import json,sys; print(next(f['fileId'] for f in json.load(sys.stdin)['data'] if f['groupId'] == '$BUDGET_ID'))")
ACTUAL_TEST_API_KEY=$(curl -sf -X POST "$ACTUAL_TEST_URL/api-keys" \
    -H "X-ACTUAL-TOKEN: $SESSION_TOKEN" -H "Content-Type: application/json" \
    -d "{\"name\":\"e2e\",\"fileIds\":[\"$FILE_ID\"]}" \
    | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['key'])")
echo "✓ API key created"

# Trigger n8n's credential Test (what the UI button calls) for password and API key
echo "Testing credentials through n8n..."
ACTUAL_TEST_API_KEY="$ACTUAL_TEST_API_KEY" ACTUAL_TEST_PASS="$ACTUAL_TEST_PASS" \
    node scripts/verify-credential-tests.mjs

# Generate workflow JSON with the real budget + account IDs
echo "Generating integration workflow..."
python3 - "$BUDGET_ID" "$ACCOUNT_ID" "$E2EE_BUDGET_ID" "$E2EE_ACCOUNT_ID" "$ACTUAL_TEST_E2E_PASS" "$ACTUAL_TEST_API_KEY" << 'PYEOF'
import json, sys

budget_id = sys.argv[1]
account_id = sys.argv[2]
e2ee_budget_id = sys.argv[3]
e2ee_account_id = sys.argv[4]
e2ee_password = sys.argv[5]
api_key = sys.argv[6]

workflow = {
    "id": "1",
    "name": "Actual Budget Integration Test",
    "nodes": [
        {
            "parameters": {},
            "id": "1",
            "name": "When clicking ‘Test workflow’",
            "type": "n8n-nodes-base.manualTrigger",
            "typeVersion": 1,
            "position": [100, 100]
        },
        {
            "parameters": {
                "budgetId": budget_id,
                "operation": "importTransactions",
                "accountId": account_id,
                "transactions": json.dumps([
                    {"date": "2024-06-01", "amount": -4200, "notes": "E2E test groceries"},
                    {"date": "2024-06-02", "amount": -1500, "notes": "E2E test coffee"}
                ])
            },
            "id": "2",
            "name": "ActualBudget Import",
            "type": "n8n-nodes-actual.actualBudget",
            "typeVersion": 1,
            "position": [300, 100],
            "credentials": {
                "actualBudgetApi": {
                    "id": "actual-cred-id"
                }
            }
        },
        {
            # Node version 3: no budgetId parameter; the budget (and its end-to-end
            # encryption password) comes from the credential.
            "parameters": {
                "resource": "transaction",
                "operation": "importTransactions",
                "accountId": e2ee_account_id,
                "transactions": json.dumps([
                    {"date": "2024-06-03", "amount": -999, "notes": "E2E test V3 encrypted"}
                ])
            },
            "id": "3",
            "name": "ActualBudget V3 Encrypted Import",
            "type": "n8n-nodes-actual.actualBudget",
            "typeVersion": 3,
            "position": [500, 100],
            "credentials": {
                "actualBudgetApi": {
                    "id": "actual-cred-v3-encrypted-id"
                }
            }
        },
        {
            # Node version 3 signed in with an API key instead of the server password.
            "parameters": {
                "resource": "transaction",
                "operation": "importTransactions",
                "accountId": account_id,
                "transactions": json.dumps([
                    {"date": "2024-06-04", "amount": -777, "notes": "E2E test V3 api key"}
                ])
            },
            "id": "4",
            "name": "ActualBudget V3 API Key Import",
            "type": "n8n-nodes-actual.actualBudget",
            "typeVersion": 3,
            "position": [700, 100],
            "credentials": {
                "actualBudgetApi": {
                    "id": "actual-cred-v3-apikey-id"
                }
            }
        }
    ],
    "connections": {
        "When clicking ‘Test workflow’": {
            "main": [[{"node": "ActualBudget Import", "type": "main", "index": 0}]]
        },
        "ActualBudget Import": {
            "main": [[{"node": "ActualBudget V3 Encrypted Import", "type": "main", "index": 0}]]
        },
        "ActualBudget V3 Encrypted Import": {
            "main": [[{"node": "ActualBudget V3 API Key Import", "type": "main", "index": 0}]]
        }
    },
    "settings": {"executionOrder": "v1"},
    "active": False
}

with open("tests/workflows/integration_test.json", "w") as f:
    json.dump(workflow, f, indent=2)

credentials = [{
    "id": "actual-cred-v3-encrypted-id",
    "name": "Actual Budget Integration Test (V3, encrypted)",
    "type": "actualBudgetApi",
    "data": {
        "url": "http://actual:5006",
        "password": "test-password",
        "budgetId": e2ee_budget_id,
        "encryptionPassword": e2ee_password
    }
}, {
    "id": "actual-cred-v3-apikey-id",
    "name": "Actual Budget Integration Test (V3, API key)",
    "type": "actualBudgetApi",
    "data": {
        "url": "http://actual:5006",
        "authMethod": "apiKey",
        "apiKey": api_key,
        "budgetId": budget_id
    }
}]
with open("tests/workflows/integration_credentials_v3.json", "w") as f:
    json.dump(credentials, f, indent=2)
print("✓ Workflow JSON written")
PYEOF

# Stop n8n to avoid port conflicts with docker compose run
docker compose -f docker-compose.test.yml stop n8n

# Import credentials + workflow and execute.
# The custom entrypoint copies dist/ from the mounted volume into the
# pre-built package dir (/n8n-nodes-actual) which has Alpine-compiled binaries.
echo "Running integration workflow..."
docker compose -f docker-compose.test.yml run --rm \
    --entrypoint /bin/sh n8n -c "
    cp -r /home/node/custom-nodes/dist /n8n-nodes-actual/dist && \
    mkdir -p /home/node/.n8n/nodes/node_modules && \
    rm -f /home/node/.n8n/nodes/node_modules/n8n-nodes-actual && \
    ln -sf /n8n-nodes-actual /home/node/.n8n/nodes/node_modules/n8n-nodes-actual && \
    n8n import:credentials --input=/home/node/custom-nodes/tests/workflows/integration_credentials.json && \
    n8n import:credentials --input=/home/node/custom-nodes/tests/workflows/integration_credentials_v3.json && \
    n8n import:workflow --input=/home/node/custom-nodes/tests/workflows/integration_test.json && \
    n8n execute --id=1
" > workflow_output.txt 2>&1

# Verify workflow succeeded
echo "Verifying workflow execution..."
if grep -q '"status": *"success"' workflow_output.txt 2>/dev/null; then
    echo "✅ Workflow executed successfully"
else
    echo "❌ Workflow did not report success"
    echo "Execution output (last 20 lines):"
    tail -n 20 workflow_output.txt | sed 's/^/  /'
    exit 1
fi

# Verify transactions landed in Actual Budget
echo "Verifying transactions in Actual Budget..."
# tail -1 strips the @actual-app/api breadcrumb logs that go to stdout; JSON is always last line
VERIFY_RESULT=$(ACTUAL_TEST_URL="$ACTUAL_TEST_URL" ACTUAL_TEST_PASS="$ACTUAL_TEST_PASS" \
    ACTUAL_TEST_BUDGET_ID="$BUDGET_ID" ACTUAL_TEST_ACCOUNT_ID="$ACCOUNT_ID" \
    node scripts/verify-actual-transactions.mjs | tail -1)

TXN_COUNT=$(echo "$VERIFY_RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin)['count'])")
if [ "$TXN_COUNT" -ge 3 ]; then
    echo "✅ Found $TXN_COUNT E2E test transactions in Actual Budget"
else
    echo "❌ Expected at least 3 E2E test transactions, found $TXN_COUNT"
    echo "   Details: $VERIFY_RESULT"
    exit 1
fi

# Verify the V3 node's transaction landed in the END-TO-END ENCRYPTED budget
echo "Verifying transaction in the encrypted Actual Budget..."
E2EE_VERIFY=$(ACTUAL_TEST_URL="$ACTUAL_TEST_URL" ACTUAL_TEST_PASS="$ACTUAL_TEST_PASS" \
    ACTUAL_TEST_BUDGET_ID="$E2EE_BUDGET_ID" ACTUAL_TEST_ACCOUNT_ID="$E2EE_ACCOUNT_ID" \
    ACTUAL_TEST_BUDGET_E2E_PASS="$ACTUAL_TEST_E2E_PASS" \
    node scripts/verify-actual-transactions.mjs | tail -1)
E2EE_COUNT=$(echo "$E2EE_VERIFY" | python3 -c "import json,sys; print(json.load(sys.stdin)['count'])")
if [ "$E2EE_COUNT" -ge 1 ]; then
    echo "✅ Found $E2EE_COUNT V3 test transaction(s) in the encrypted budget"
else
    echo "❌ Expected the V3 test transaction in the encrypted budget, found $E2EE_COUNT"
    echo "   Details: $E2EE_VERIFY"
    exit 1
fi

# Run unit and integration vitest tests
export RUN_ACTUAL_INTEGRATION="true"
export ACTUAL_TEST_URL
export ACTUAL_TEST_PASS
export ACTUAL_TEST_BUDGET_ID="$BUDGET_ID"
export ACTUAL_TEST_ACCOUNT_ID="$ACCOUNT_ID"
export ACTUAL_TEST_CATEGORY_ID="$CATEGORY_ID"
export ACTUAL_TEST_PAYEE_ID="$PAYEE_ID"
export ACTUAL_TEST_E2EE_BUDGET_ID="$E2EE_BUDGET_ID"
export ACTUAL_TEST_E2EE_ACCOUNT_ID="$E2EE_ACCOUNT_ID"
export ACTUAL_TEST_E2E_PASS

set +e
npm run test:run
TEST_EXIT=$?
set -e

if [ $TEST_EXIT -eq 0 ]; then
    echo "Tests passed!"
else
    echo "Tests failed."
    exit $TEST_EXIT
fi
