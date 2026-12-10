## NES Emulator TypeScript Port Strategy

## Architectural Guidelines & Performance Pitfalls

* TypedArrays for Memory: Use Uint8Array for memory banks and Uint16Array for addresses to enforce automatic 8-bit and 16-bit hardware wrapping.
* Primitive Types Only: Avoid creating heavy objects or classes for registers or bytes. Stick to primitive numbers to prevent Garbage Collection (GC) thrashing in hot paths.
* Const Enums: Use const enum for CPU flags, registers, and MMIO map addresses to ensure zero runtime overhead via compiler inlining.
* Strict Type Safety: Enable absolute strict mode to catch type mismatches, preventing corrupted opcode decoding or out-of-bounds memory access.
* No any or unknown: Ensure noImplicitAny is enforced. Dynamic type resolution forces V8 to bypass optimization pathways, tanking execution speed.
* Inline Hot-Path Math: Keep bitwise masking (e.g., address & 0xFF) inline inside the execution loop rather than wrapping them in heavy helper function calls.

------------------------------

## Optimized tsconfig.json
Save this file as tsconfig.json in your project root. It is configured for maximum type safety during development while targeting clean, high-performance modern JavaScript execution.

{
  "compilerOptions": {
    /* Target & Environment */
    "target": "ES2022",                          // Outputs modern JS optimized for modern V8 engines
    "module": "NodeNext",                        // Modern module resolution
    "moduleResolution": "NodeNext",
    "lib": ["ES2022", "DOM"],                    // Includes DOM if rendering to a canvas element

    /* Strict Type-Checking Options */
    "strict": true,                              // Enables all strict type-checking options
    "noImplicitAny": true,                       // Prevents fallback to dynamic typing
    "strictNullChecks": true,                    // Eliminates "cannot read property of undefined" errors
    "strictFunctionTypes": true,                 // Ensures function callbacks match hardware interfaces
    "noImplicitThis": true,                      // Guarantees proper context inside CPU/PPU structures
    "alwaysStrict": true,                        // Parses in ECMAScript strict mode and emits "use strict"

    /* Additional Checks */
    "noUnusedLocals": true,                      // Flags unused variables in hot paths
    "noUnusedParameters": true,                  // Flags unused arguments in opcodes
    "noImplicitReturns": true,                   // Ensures all opcode switch paths return cycle counts
    "noFallthroughCasesInSwitch": true,           // Prevents accidental opcode execution fallthrough

    /* Optimization & Emit */
    "removeComments": true,                      // Shrinks file size for faster parsing
    "sourceMap": true,                           // Essential for debugging assembly step-throughs
    "isolatedModules": true,                     // Ensures safety if using fast bundlers like Esbuild
    "preserveConstEnums": false,                 // Forces compiler to inline const enums completely
    
    /* Advanced Interop */
    "esModuleInterop": true,                     // Smooth integration with legacy JS modules
    "forceConsistentCasingInFileNames": true,    // Prevents cross-platform file system bugs
    "skipLibCheck": true                         // Speeds up compilation by skipping declaration files
  },
  "include": ["src/**/*"]                        // Points to your emulator source directory
}

------------------------------

## Implementation Checklist

* Initialize repository and place tsconfig.json in the root folder.
* Create src/types.ts containing explicitly defined Byte, Address, and Word type aliases.
* Refactor memory maps and CPU registers into inline const enum structures.
* Wrap memory arrays (RAM, VRAM) inside native Uint8Array buffers.
* Convert the primary execution loop to use explicit Opcode types within a strict lookup interface.
