# LTM Brainstorm
> A local-first AI brainstorming assistant featuring continuous Long-Term Memory, persona management, and complete data privacy via on-device LLM integration.

## Overview
LTM Brainstorm is a desktop application designed to solve the context-loss problem inherent in standard LLM sessions. It acts as a continuous, privacy-first conversational agent that remembers past interactions, ideas, and facts. Under the hood, the application captures user inputs and assistant responses, automatically generating vector embeddings using local transformer models. These embeddings are stored in a specialized SQLite vector database, allowing the system to perform semantic similarity searches and dynamically inject relevant historical context into the prompt via Retrieval-Augmented Generation (RAG). All processing, from embedding to inference, occurs entirely on-device to ensure maximum data security.

## Key Features
* **Long-Term Contextual Memory:** Automatically embeds and stores conversation history, retrieving semantically relevant past interactions to inform current responses.
* **Dynamic Persona & Settings Management:** Allows users to switch between customized AI personas, adjusting context windows, memory isolation, and deep-thinking modes within a dedicated interface.
* **Fully Local RAG Architecture:** Combines local Ollama inference with on-device vectorization via `sqlite-vec` and `@xenova/transformers`, guaranteeing zero cloud dependency.

## Technical Architecture
* **Frontend/UI:** Vanilla JavaScript, HTML5, CSS3, Electron Renderer Process
* **Backend/Logic:** Node.js (Electron Main Process), `@xenova/transformers`, local Ollama API
* **Infrastructure/Hardware:** SQLite3 with `sqlite-vec` extension, local GPU/VRAM hardware metrics

## Setup & Deployment
1. Install project dependencies using `npm install`.
2. Ensure Ollama is installed and running locally on port 11434 with your preferred `.gguf` models downloaded.
3. Run the application in development mode with `npm start`.
4. Build the executable for production deployment using `npm run dist`.