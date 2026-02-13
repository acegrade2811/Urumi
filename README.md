# Urumi Store Provisioning Platform (Round 1)

## 🏗️ System Design & Tradeoffs
* **Orchestration**: Built a native Kubernetes orchestrator in Node.js that manages store lifecycles using Helm.
* **Isolation**: Implemented **Namespace-per-store** multi-tenancy to ensure strict data and resource boundaries.
* **Security**: No hardcoded secrets; dynamic MySQL passwords are generated via `crypto.randomBytes` and passed as Helm values.
* **Idempotency**: The system features a reconciliation loop that scans the cluster state to recover store status even if the server restarts.

## 📈 Scaling Plan (SDE-Level Differentiators)
* **Horizontal Scaling**: The API and Orchestrator are stateless and can be scaled via a K8s Deployment. I would move the in-memory `stores` array to a persistent database like PostgreSQL for shared state across replicas.
* **Stateful Constraints**: Stores use **StatefulSets and PersistentVolumeClaims (PVCs)** for MySQL. To scale horizontally, I would implement a shared storage class (like Longhorn or Amazon EFS) or move to a managed database service.
* **Abuse Prevention**: Rate-limiting is implemented at the API level. For production, I would add **ResourceQuotas** and **LimitRanges** per namespace to prevent any single store from monopolizing cluster resources.

## 🚀 Setup & Usage
### Local (WSL2 / K3s)
1. Run `npm install` in the `api/` folder.
2. Start the orchestrator: `node index.js`.
3. Open the dashboard at `http://localhost:3000`.

### Production Deployment
1. Use the provided `helm/woo-store/values-prod.yaml`.
2. Update the `host` to your real domain and change service type to `LoadBalancer`.
3. (Optional) Install `cert-manager` for automatic TLS/HTTPS.
