// Every panel test file starts from a clean page and a clean store of rendered components.

import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

afterEach(() => cleanup())
