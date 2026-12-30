# Adaptive Cournot Competition under Stochastic Demand

A synthetic-demand forecasting and adaptive Cournot competition simulation built in Python, paired with an interactive browser-based simulator ([`site/simulator.html`](site/simulator.html)) and overview page ([`site/index.html`](site/index.html)).

> **Note:** All demand data in this project is synthetically generated to study model behavior. It does not represent real-world sales data.

## Overview

The project models symmetric firms competing by choosing monthly production quantities in a market with shifting demand. It is structured around three stages:

1. **Demand Generation (`market_project/demand.py`)** — Creates a deterministic monthly inverse-demand series combining trend, annual seasonality, and persistent AR(1) shocks using NumPy.
2. **One-Step Forecasting (`market_project/forecast.py`)** — Fits a `SARIMAX(1, 0, 0)` model with calendar features on a training split and generates leak-free one-step-ahead forecasts over the test window, benchmarked against a seasonal naive baseline.
3. **Adaptive Cournot Simulation (`market_project/cournot.py`)** — Simulates firms updating quantities each period via damped best responses to rivals' previous outputs, computing clearing prices, profits, and distance to the Nash equilibrium.

The pipeline (`market_project/run.py`) runs the simulation across fixed-demand, moving-demand, and multi-seed scenario setups, exporting CSV tables and plots to [`results/`](results/). A client-side JavaScript version in [`site/sim/`](site/sim/) powers the interactive simulator with no external runtime dependencies.

## Results

### Demand Forecast
![Demand Forecast](results/demand_forecast.png)

### Training Residuals
![Training Residuals](results/training_residuals.png)

### Fixed-Demand Convergence
![Fixed-Demand Convergence](results/fixed_convergence.png)

### Moving Equilibrium
![Moving Equilibrium](results/moving_equilibrium.png)

### Scenario Tracking
![Experiment Tracking](results/experiment_tracking.png)

## How to Run

### 1. Install Dependencies

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### 2. Run the Simulation Pipeline

```powershell
python -m market_project.run
```

This regenerates the CSVs, JSON summary, and plots inside [`results/`](results/).

### 3. Open the Interactive Simulator

Start a local server from the project root and open [`site/index.html`](site/index.html) or [`site/simulator.html`](site/simulator.html):

```powershell
python -m http.server 8000
```

Then visit `http://localhost:8000/site/simulator.html`.

## Project Structure

```text
├── market_project/     # Demand generation, SARIMAX forecasting, Cournot engine, runner
├── results/            # Generated plots, CSV tables, and summary.json
├── site/               # Overview page (index.html) and interactive simulator
│   └── sim/            # Client-side JS port of the simulation engine
├── tests/              # Reproducibility and parity checks
├── publish/            # Static assets bundle for deployment
├── cloudflare.config.ts
└── requirements.txt
```
