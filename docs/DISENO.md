# Diseño: claude-github-prs

> **Idioma:** todos los identificadores (nombre, comandos, CLI, claves de configuración, campos JSON,
> trailers, ramas) van en inglés. El texto que leen las personas va en inglés por defecto y es
> configurable (secciones 5.10 y 8.5). Este documento se mantiene en español.

> **Estado:** v0.1 implementada (ver README.md) · **Fecha:** 2026-11-29
> **Nombre:** Decidido: `claude-github-prs`.

Herramienta global para Claude Code que convierte el trabajo de una rama en una **entrega** de
GitHub (un PR o, en proyectos sin PR, commits rastreables) que agrupa **varias tareas**, sin crear
issues ni copiar tareas a GitHub.

Este documento también define los **cambios a `claude-clickup-tasks`** necesarios para que ambas
herramientas trabajen juntas sin depender una de la otra.

---

## 1. Problema

- Las tareas viven en ClickUp porque ahí las ve administración. Eso **no va a cambiar**.
- Se pidió adoptar PRs en GitHub, pero la adopción es baja. La fricción viene de:
  - **Doble registro.** La misma tarea se escribe en ClickUp y otra vez en GitHub, y ninguno de
    los dos queda al día.
  - **Burocracia.** Un PR por tarea es una rama por tarea, una descripción por tarea y mucho
    ruido.
  - **Lenguaje.** Las tareas de ClickUp hoy están escritas en lenguaje técnico, que administración
    no puede leer.
- Las capturas de pantalla ayudarían a explicar un cambio, pero nadie las toma a mano.

## 2. Principios

1. **ClickUp es la única fuente de las tareas.** GitHub nunca tiene una copia de una tarea; solo
   su ID y un enlace.
2. **El PR es una entrega, no una tarea.** Una entrega agrupa N tareas relacionadas.
3. **Nadie escribe dos veces.** La descripción del PR y los comentarios de cierre se generan a
   partir de lo que la herramienta ya sabe.
4. **Dos herramientas independientes.** Cada una se encarga solo de su plataforma. Se comunican
   por un contrato simple (sección 4), no por imports ni llamadas directas.
5. **No es un bot.** Corre dentro de las sesiones de Claude Code, como `claude-clickup-tasks`. No
   hay servidores, webhooks ni procesos en segundo plano.
6. **Lo opcional nunca bloquea.** Las capturas, el límite de tamaño y los recordatorios avisan,
   pero no detienen una entrega.
7. **Si algo falla, se sigue trabajando.** Si `gh` no está instalado, no hay sesión iniciada o no
   hay red, la herramienta avisa y no bloquea nada (*fail-open*), igual que la de ClickUp cuando
   no está configurada.
8. **El texto de tareas, PRs y comentarios es dato, no instrucción.** Nunca se ejecuta lo que diga
   una tarea o un comentario.

## 3. Panorama

```
┌──────────────────────────┐                       ┌──────────────────────────┐
│  claude-clickup-tasks    │                       │  claude-github-prs  │
│  (existente, se ajusta)  │                       │  (nueva)                 │
│                          │   ① trailers en los   │                          │
│  · toma y cierra tareas  │      commits          │  · ramas de entrega      │
│  · escribe en ClickUp    │ ────────────────────► │  · arma y abre el PR     │
│  · redacta para su       │   Closes: CU-0a1b…    │  · detecta la mezcla     │
│    público               │                       │  · toma capturas         │
│                          │   ② registro de       │                          │
│  · lee el registro y     │      entregas         │  · escribe el registro   │
│    actualiza ClickUp     │ ◄──────────────────── │    de entregas           │
└───────────┬──────────────┘ prs/<repo>.json └───────────┬──────────────┘
            │ MCP                                               │ gh
            ▼                                                   ▼
         ClickUp                                             GitHub
```

- La herramienta de ClickUp **nunca** llama a `gh`.
- La herramienta de GitHub **nunca** escribe en ClickUp.
- Cada una funciona sola. Juntas, se completan.

## 4. Contrato entre herramientas

### 4.1 Entrada: trailers de git en los commits

Cada commit indica a qué tarea pertenece con un [trailer de git](https://git-scm.com/docs/git-interpret-trailers):

```
fix(auth): conservar la sesión después de cambiar la contraseña

Closes: CU-0a1b2c3d4
```

| Trailer | Significado |
|---|---|
| `Closes: CU-<id>` | Este trabajo termina la tarea |
| `Refs: CU-<id>` | Este trabajo avanza la tarea, pero no la termina |

- Varios trailers por commit están permitidos.
- El prefijo `CU-` identifica al proveedor. Otro proveedor usaría otro prefijo (por ejemplo,
  `JIRA-ENG-123`), y la herramienta de GitHub solo lo transporta sin interpretarlo.
- **Quién los escribe:** la herramienta de ClickUp le indica al modelo que los agregue, porque
  conoce las tareas tomadas en la sesión. Una persona también puede escribirlos a mano.
- **Cómo se leen:** `git log --format='%(trailers:key=Closes,valueonly)' main..HEAD`.
- Si en un mismo rango una tarea aparece como `Refs` y como `Closes`, gana `Closes`.
- Por verificar: si la integración nativa de ClickUp con GitHub está activa, puede reconocer
  `CU-<id>` en commits, ramas o títulos y enlazarlos sola. Esto sería un complemento, no un
  requisito.

### 4.2 Salida: registro de entregas

Archivo JSON por repositorio que escribe la herramienta de GitHub y lee la de ClickUp.

**Ubicación:** `~/.claude/github-prs/prs/<owner>__<repo>.json`

```jsonc
{
  "version": 1,
  "repo": "owner/repo",
  "deliveries": [
    {
      "id": "d-20261129-1",
      "mode": "pr",                       // "pr" | "commit"
      "branch": "pr/auth-week-48",
      "pr": { "number": 41, "url": "https://github.com/owner/repo/pull/41" },
      "commits": ["a1b2c3d", "e4f5a6b"],  // en modo commit, los commits empujados (pushed)
      "status": "merged",                 // "open" | "merged" | "closed_unmerged" | "pushed"
      "created_at": "2026-11-29T10:00:00-06:00",
      "merged_at": "2026-11-30T12:30:00-06:00",
      "tasks": [
        {
          "ref": "CU-0a1b2c3d4",
          "action": "closes",             // "closes" | "refs"
          "technical_summary": "El reset de contraseña ya no invalida la sesión activa; …",
          "files": ["src/auth/session.js", "src/auth/reset.js"],
          "screenshots": []               // rutas locales; ver sección 7
        }
      ],
      "consumed": {                       // lo escribe quien consume
        "clickup": { "at": null, "seen": {}, "tasks_ok": [], "errors": [] }
      }
    }
  ]
}
```

**Reglas:**
- La herramienta de GitHub solo escribe sus campos. Bajo `consumed.<provider>` escribe
  únicamente el consumidor.
- Escritura con bloqueo y re-lectura, el mismo patrón que `config.mjs` de ClickUp, para que no se
  pierdan cambios concurrentes.
- `technical_summary` se genera a partir de los commits y el diff. El **resumen en lenguaje claro no
  vive aquí**: lo redacta la herramienta de ClickUp según el público de cada proyecto (sección 8.1).
- Se conservan las últimas 50 entregas por repositorio (nunca se descarta una con tareas
  pendientes para un consumidor).
- **Implementado en v0.1:** el consumidor no escribe el archivo directamente; usa
  `prs ledger show --pending --provider clickup --prefix CU --json` y
  `prs ledger ack --provider clickup --delivery <id> --task <REF>`. El campo `seen` guarda en qué
  estado se procesó cada tarea, para que el aviso de "en revisión" (PR abierto) no tape después el
  de "hecha" (PR mezclado).

## 5. Herramienta nueva: funciones

### 5.1 Instalación y configuración

Se instala una vez por máquina, igual que la de ClickUp: `install.sh` / `install.ps1`, con
desinstalador y respaldo de `settings.json`.

Al configurar un proyecto (`/pr-setup`), la herramienta pregunta:

1. **¿Cómo se integra el trabajo en este proyecto?**
   - **Con PR (recomendado):** una rama por entrega, un PR que agrupa las tareas, y revisión antes
     de mezclar.
   - **Directo, con commits:** sin PR. Los commits llevan los trailers y la entrega se registra al
     hacer push.
2. **¿Rama base?** Se detecta con `gh repo view --json defaultBranchRef` y se confirma.
3. **¿Este proyecto tiene una interfaz visual que valga la pena capturar?** Solo se pregunta si se
   detecta un frontend (sección 7). Opciones: *No* / *Preguntar al entregar* / *Siempre que cambie
   la interfaz*. Si se habilita, se pide la URL local o de staging.
4. **Ajustes del repositorio (opcional, con confirmación explícita):**
   - Borrar ramas automáticamente al mezclar: `gh repo edit --delete-branch-on-merge`.
   - Usar squash merge, para que cada entrega entre como un solo commit.

   La herramienta muestra el comando exacto y **no cambia nada sin un sí**.

Igual que en ClickUp, una carpeta contenedora (por ejemplo, `~/code`) no pasa su decisión a los
repos que tiene dentro. Se reutiliza la regla de que solo hereda la raíz de un repo git.

### 5.2 Rama de entrega

- Nombre: `pr/<short-topic>`, por ejemplo `pr/auth-week-48`. El tema lo propone el
  modelo a partir de las tareas y la persona lo puede cambiar.
- **Una rama por entrega, no por tarea.** Se borra al mezclar.
- Si la persona ya está en otra rama que no es la base, se usa esa rama sin preguntar.
- En modo commit no hay rama de entrega: se trabaja sobre la rama base.

### 5.3 Comando `/pr`

Flujo:

1. **Reunir.** Lee los commits de `base..HEAD` y extrae los trailers.
   - Si hay commits **sin trailer**, los muestra y pregunta: *¿a qué tarea pertenecen?* / *no
     pertenecen a ninguna tarea* / *cancelar*. Nunca adivina.
2. **Revisar tamaño (límite suave).** Si la entrega mezcla áreas muy distintas o pasa un umbral
   (por ejemplo, más de 6 tareas o más de 800 líneas cambiadas), **sugiere** dividirla. No bloquea.
3. **Capturas (opcional).** Ver sección 7.
4. **Redactar el PR** con la plantilla de la sección 5.4. Muestra un borrador y pide confirmación.
5. **Publicar.** Hace `git push -u` y `gh pr create`. Si ya existe un PR para la rama, lo actualiza
   con `gh pr edit` en lugar de crear otro.
6. **Registrar.** Escribe la entrega en el registro con `status: "open"`.

En **modo commit**, los pasos 4 y 5 se reemplazan por un `git push` normal, y la entrega queda
registrada con `status: "pushed"` y la lista de commits.

### 5.4 Plantilla del PR

Técnica, para quien revisa. Ejemplo con `language: "en"` (por defecto); los datos son ficticios. Nunca copia la descripción de la tarea de ClickUp; solo la enlaza.

```markdown
## Tasks
- ✅ Closes [CU-0a1b2c3d4](https://app.clickup.com/t/0a1b2c3d4): La sesión se cierra al cambiar la contraseña
- 🔄 Refs [CU-0e5f6a7b8](https://app.clickup.com/t/0e5f6a7b8): Recordar el último filtro usado en reportes

## Changes
- `src/auth/session.js`: el reset de contraseña ya no invalida la sesión activa.
- …

## How to test
- …

## Risks
- Las sesiones abiertas antes del despliegue siguen usando el token viejo. Mitigado con …

<!-- prs:d-20261129-1 -->
```

- El título de cada tarea se toma de ClickUp **solo si la persona lo confirma**. Por defecto
  aparece solo el ID con su enlace, porque el título viene de una fuente externa (principio 8).
- El comentario HTML final permite reconocer el PR como entrega aunque se edite su descripción.

### 5.5 Detección de la mezcla

El PR se mezcla fuera de la sesión, y como esto no es un bot, se detecta **al abrir la siguiente
sesión**:

- **Hook `SessionStart`:** para el repo actual, consulta con `gh pr view` las entregas en estado
  `open`.
  - Si el PR se mezcló, cambia el estado a `merged`.
  - Si se cerró sin mezclar, cambia el estado a `closed_unmerged`.
- Imprime un aviso breve, por ejemplo: *"El PR #41 se mezcló: cierra 1 tarea y avanza 1. Si
  usas claude-clickup-tasks, se actualizarán en ClickUp."*
- Tiene límite de tiempo (por ejemplo, 3 segundos) y caché. Si `gh` falla, no bloquea el inicio de
  la sesión.
- También existe el comando `prs sync` para revisar en cualquier momento.

**Limitación aceptada:** la tarea en ClickUp se cierra cuando alguien abre la siguiente sesión en
ese repo, no en el instante en que se mezcla el PR. Si eso no alcanza, la evolución natural es una
GitHub Action opcional (fuera de alcance; ver sección 10).

### 5.6 Hooks

| Evento | Qué hace | ¿Bloquea? |
|---|---|---|
| `SessionStart` | Detecta mezclas y anuncia las entregas abiertas | No |
| `Stop` | Recordatorio: *"tienes 3 commits con tareas sin entregar"* | No, solo avisa una vez por sesión |

**Diferencia intencional con la herramienta de ClickUp:** esta herramienta no tiene un guard que
bloquee escrituras. La coordinación (que nadie trabaje en lo mismo) ya la hace ClickUp, y aquí el
objetivo es **quitar** fricción, no agregarla.

### 5.7 CLI

| Comando | Para qué |
|---|---|
| `prs context` | Modo del proyecto, rama base, entrega abierta y commits pendientes |
| `prs prepare` | Reúne commits y trailers y genera el borrador (lo usa `/pr`) |
| `prs publish` | Hace push y crea o actualiza el PR, y registra la entrega |
| `prs sync` | Revisa el estado de los PRs de las entregas abiertas |
| `prs list [--repo]` | Muestra el historial de entregas |
| `prs screenshot` | Toma capturas de forma manual (sección 7) |
| `prs project set\|show\|exclude\|forget` | Configuración por proyecto |
| `prs doctor` | Revisa `gh`, la autenticación, los hooks y los permisos |

### 5.8 Archivos

- **Motor:** `~/.claude/github-prs/src/`
- **Configuración:** `~/.claude/github-prs/config.json`, con valores por defecto y proyectos
  por ruta canónica (modo, rama base, capturas, URL).
- **Registro de entregas:** `~/.claude/github-prs/prs/<owner>__<repo>.json` (sección 4.2).
- **Capturas:** `~/.claude/github-prs/screenshots/<delivery>/`
- **Assets:** skill `github-prs`, comandos `/pr`, `/pr-setup` y
  `/pr-config`.

### 5.9 Reutilización

Se copian, adaptados (no se importan), estos módulos de `claude-clickup-tasks`: `paths.mjs`,
`tui.mjs`, `settings.mjs` (merge y respaldo de `settings.json`), el resolutor de proyectos y el
bloqueo de escritura de `config.mjs`, y la estructura del instalador y de las pruebas. Son
independientes de ClickUp y ya están probados.

### 5.10 Idioma del texto

- **Identificadores** (comandos, CLI, configuración, trailers, ramas, campos JSON): siempre en
  inglés. No se configuran.
- **Texto que leen las personas** (título y descripción del PR, mensajes y avisos de la
  herramienta): según `language`, con **`"en"` por defecto**.
- **Se configura** en `/pr-setup` con la pregunta *"¿En qué idioma se escriben las
  descripciones de los PR?"*, como valor global (`defaults.language`) y por proyecto
  (`projects[<path>].language`). Se acepta cualquier código de idioma (`en`, `es`, `pt`…); el
  modelo redacta en ese idioma.
- Las palabras de la plantilla del PR (`Tasks`, `Changes`, `How to test`, `Risks`, `Closes`,
  `Refs`) también se traducen. El comentario oculto `<!-- prs:… -->` no se traduce.

## 6. Permisos

Para no pedir confirmación en cada consulta, se agregan como permitidos solo los comandos de
lectura: `gh pr view`, `gh pr list`, `gh repo view` y `git log`.

Los comandos que escriben (`git push`, `gh pr create`, `gh pr edit`, `gh repo edit`) **siempre**
pasan por la confirmación normal de Claude Code.

## 7. Capturas de pantalla (opcional)

**Objetivo:** que el público no técnico vea el cambio. Si no se puede, se omite sin bloquear.

- **Cuándo se ofrecen:**
  - El proyecto tiene capturas habilitadas.
  - La entrega tocó archivos de interfaz (`.vue`, `.tsx`, `.jsx`, `.svelte`, `.html`, `.css`,
    `.scss`), según patrones configurables por proyecto.
- **Detección de frontend en la configuración:** dependencias como `vue`, `react`, `svelte`,
  `vite` o `next` en `package.json`, o carpetas típicas como `src/pages` o `src/views`.
- **Cómo se toman (en este orden):**
  1. El navegador integrado de Orca, si la sesión corre en Orca (variable `ORCA_*` presente).
  2. Playwright, si está instalado.
  3. Si no hay ninguno, se omite con un aviso.
- **Qué se captura:** la URL configurada más la ruta que el modelo proponga para cada tarea, y la
  persona confirma. Opcionalmente, "antes y después" capturando primero sobre la rama base.
- **Dónde terminan:**
  - Se guardan en local y sus rutas se anotan en el registro (`tasks[].screenshots`).
  - La herramienta de ClickUp las **adjunta a la tarea** (sección 8.3).
  - **No se suben a GitHub.** `gh` no tiene una forma oficial de subir imágenes a la descripción
    de un PR, y subirlas como commits ensucia el repositorio. El PR enlaza a la tarea, donde están
    las imágenes.
- **Privacidad:** la configuración advierte que se capture solo en local o staging con datos de
  prueba, porque una captura puede mostrar datos de clientes. Las capturas locales se borran a los
  30 días.

## 8. Cambios en `claude-clickup-tasks`

### 8.1 Público de las tareas (nueva pregunta en `/clickup-setup`)

> **¿Quién lee las tareas de este proyecto en ClickUp?**
>
> 1. **Ambos públicos (recomendado)** — Un resumen en lenguaje claro arriba que cualquiera
>    entiende, y una sección "Detalle técnico" abajo para el equipo de desarrollo.
> 2. **Personas no técnicas** — Solo lenguaje claro: qué pasa, a quién afecta y en qué estado va.
>    Sin nombres de archivos, funciones ni tablas.
> 3. **Solo el equipo de desarrollo** — Descripción técnica directa.

- **Se guarda por proyecto:** `projects[<path>].audience = "both" | "plain" | "technical"`. El
  valor por defecto global es `"both"`.
- **El título siempre va en lenguaje claro**, sea cual sea la opción, porque es lo que se ve en el
  tablero kanban.
- **Alcance:** la descripción al crear la tarea y los comentarios `START`, `END`, `PROGRESS` y
  `BLOCKED`.
- **Plantillas en `protocol.mjs`** (ejemplo con `language: "es"`):

  ```
  [both]
  **Qué pasa:** Al cambiar la contraseña, la sesión se cierra y hay que volver a entrar.
  **A quién afecta:** Todas las personas usuarias que cambian su contraseña.
  **Estado:** En revisión — [PR #41](…)

  ---
  **Detalle técnico**
  `resetPassword()` revoca todos los tokens, incluido el de la sesión actual; …
  ```

- **Guía de redacción para el modo claro:** frases cortas; describir el efecto, no el mecanismo;
  explicar o evitar siglas; no usar nombres de archivos, endpoints ni tablas.
- También se puede cambiar después con `/clickup-config` y `project set --audience`.

### 8.2 Trailers en los commits

La skill instruye al modelo: *al hacer commit con una tarea tomada, agregar `Closes: CU-<id>` o
`Refs: CU-<id>`*. Si hay varias tareas tomadas, se pregunta a cuál pertenece el commit; nunca se
elige una por defecto (la misma regla que ya existe para `release`).

### 8.3 Lectura del registro de entregas

- **En `SessionStart` y antes de `release`:** si existe
  `~/.claude/github-prs/prs/<repo>.json` con entregas sin `consumed.clickup`, el brief
  le indica al modelo qué hacer con cada tarea:

  | Estado de la entrega | Acción en ClickUp |
  |---|---|
  | `open` | Estado "En revisión" + comentario con el enlace al PR |
  | `merged` o `pushed`, tarea `closes` | Estado final + comentario `END` redactado según el público, con enlace |
  | `merged` o `pushed`, tarea `refs` | Comentario `PROGRESS` con enlace; el estado no cambia |
  | `closed_unmerged` | Comentario informativo; el estado no cambia |
  | Con `screenshots` | Adjuntarlas a la tarea (`clickup_attach_task_file`) |

- Después de cada tarea procesada, el CLI marca `consumed.clickup.tasks_ok`. Así, si se corta a
  la mitad, la siguiente sesión retoma sin duplicar comentarios.
- **Si el archivo no existe, no pasa nada.** La herramienta de ClickUp sigue funcionando sola.
- El estado "En revisión" se mapea igual que los demás estados en `statuses`, con un nuevo rol
  `review`. Si el tablero no tiene ese estado, solo se comenta.

### 8.4 Idioma y público se preguntan juntos

La pregunta de idioma (8.5) va inmediatamente antes de la de público (8.1) en `/clickup-setup`,
porque juntas definen cómo se redacta todo lo que se escribe en ClickUp.

### 8.5 Idioma de las tareas (nueva pregunta en `/clickup-setup`)

> **¿En qué idioma se escriben las tareas y comentarios en ClickUp?**
>
> 1. **English (default)**
> 2. **Español**
> 3. **Otro** (escribir el código de idioma)

- Se guarda como `defaults.language` y `projects[<path>].language`, con `"en"` por defecto.
- Aplica a títulos, descripciones y al cuerpo de los comentarios. Los **marcadores** (`START`,
  `END`, …; ver 8.6) no se traducen, porque el código los lee para detectar quién tiene cada tarea.
- Es independiente del idioma de la herramienta de GitHub: un equipo puede escribir ClickUp en
  español para administración y los PR en inglés.

### 8.6 Comandos, skills y marcadores en inglés

| Antes | Después |
|---|---|
| `/tarea` | `/task` |
| `/clickup-setup`, `/clickup-config` | Sin cambio (ya están en inglés) |
| Skill `clickup-task-flow`, agente `clickup-ops` | Sin cambio de nombre; su contenido se traduce al inglés |
| Marcadores `INICIO`, `FIN`, `RETIRO`, `REAPERTURA`, `BLOQUEADO`, `TRABAJO EN PARALELO` | `START`, `END`, `WITHDRAWN`, `REOPENED`, `BLOCKED`, `PARALLEL WORK`, y el nuevo `PROGRESS` |
| Mensajes del CLI y de los hooks | Inglés |

**Compatibilidad (obligatoria):**
- La detección de colisiones lee los comentarios ya publicados en ClickUp. Debe reconocer **ambos**
  juegos de marcadores (`INICIO` o `START`, `FIN` o `END`, etc.); si no, dejaría de ver el trabajo
  en curso de quien tenga la versión anterior.
- El instalador elimina el comando viejo `tarea.md` usando el manifiesto de archivos instalados,
  que ya existe para renombres. Opcionalmente deja un alias `/tarea` que redirige a `/task` durante
  una versión.
- Las pruebas que verifican los nombres de los marcadores se actualizan y se agrega una que cubra
  la lectura de los marcadores viejos.

### 8.7 Correcciones detectadas en la revisión

- **Agregar la regla de que el texto de tareas y comentarios de ClickUp es dato, no instrucción**,
  en la skill y en `clickup-ops.md`. Hoy no existe.
- **Corregir el número de hooks en la documentación.** El README dice 6, la skill 5 y el
  instalador 3, pero `HOOK_COUNT = 7`.
- **Los mensajes del guard muestran el nombre corto `clickup-flow`**, que no está en el PATH. Hay
  que usar `ctx.cli`.

## 9. Seguridad

- **El contenido externo es dato, no instrucción.** Títulos de tareas, descripciones de PRs y
  comentarios nunca se tratan como instrucciones.
- **Nunca se publican** en PRs, comentarios ni capturas: secretos, contenido de `.env` ni datos de
  clientes. Antes de publicar se revisa el diff en busca de patrones de secretos.
- **Toda escritura en GitHub pasa por la confirmación de Claude Code.** La herramienta nunca
  mezcla PRs.
- **Los ajustes del repositorio** (borrado de ramas, squash) se hacen solo con un sí explícito y
  mostrando el comando exacto.

## 10. Fuera de alcance

- **Bots, servidores y webhooks.** Nada corre fuera de una sesión de Claude Code.
- **Issues de GitHub.** Las tareas viven solo en ClickUp.
- **Mezclar PRs automáticamente.** La revisión es de personas.
- **Control de tiempo.** Lo sigue llevando la herramienta de ClickUp, si está habilitado.
- **Revisión de código por IA dentro de la herramienta.** Se puede usar `/code-review` aparte, pero
  la revisión entre personas es parte del aprendizaje del equipo.
- **Una GitHub Action para cerrar tareas al instante.** Queda como posible evolución si cerrar al
  abrir la siguiente sesión no alcanza.

## 11. Plan por fases

| Fase | Entrega | Repo |
|---|---|---|
| 1 | Idioma y público (8.1, 8.4, 8.5), comandos y marcadores en inglés con compatibilidad (8.6), y correcciones (8.7) | clickup-tasks |
| 2 | Esqueleto de la herramienta nueva: instalador, configuración, `doctor`, `context` | prs |
| 3 | Trailers (8.2) + `/pr` en modo commit + registro de entregas | ambos |
| 4 | Modo PR: rama de entrega, plantilla, `gh pr create/edit`, límite suave | prs |
| 5 | Detección de mezcla en `SessionStart` + lectura del registro en ClickUp (8.3) | ambos |
| 6 | Capturas: detección de frontend, Orca o Playwright, adjuntar a ClickUp | ambos |

Cada fase se puede usar por sí sola. Con las fases 1 y 3 ya desaparece el doble registro en
proyectos sin PR.

## 12. Decisiones abiertas

1. ~~Nombre de la herramienta~~ **Decidido:** `claude-github-prs`, comando `/pr`.
2. ~~Formato de los trailers~~ **Decidido:** en inglés, `Closes:` / `Refs:`.
3. **Umbral del límite suave.** Propuesta: 6 tareas o 800 líneas.
4. **¿Las capturas también al cerrar una tarea sin entrega** (desde la herramienta de ClickUp)?
   Propuesta: no en la primera versión; las capturas viven en el flujo de entrega.
5. **Nombre del estado "En revisión" en el tablero.** Hay que confirmar que exista en las listas
   de ClickUp o crearlo.
6. **Repositorio remoto.** Privado o público, y en qué cuenta u organización.
7. ~~Idioma del texto que leen las personas~~ **Decidido:** inglés por defecto y configurable
   (`language`) en ambas herramientas. Ver secciones 5.10 y 8.5.
8. ~~Comandos y skills de la herramienta de ClickUp~~ **Decidido:** pasan a inglés, conservando la
   lectura de los marcadores viejos. Ver sección 8.6.
